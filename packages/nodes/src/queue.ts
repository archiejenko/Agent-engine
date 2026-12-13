import { loadOffersConfig, loadSendRulesConfig, type SendRulesConfig } from "@ae/config";
import type { CampaignAllocation, OffersConfig, Origin, PlanCampaign } from "@ae/contracts";
import { checkAllocation } from "@ae/guardrails";
import { insertTaskWithTicket } from "@ae/infra";
import type { Storage, StoredTask } from "@ae/storage";
import { contactsFindNode, precheckContact, verifyEmailNode } from "./contacts.ts";
import { nextBestOfferNode } from "./next-best-offer.ts";
import { campaignForAllocation, outboundLetterNode, registeredOffice } from "./outbound-letter.ts";
import { reportNode } from "./report.ts";
import type { ToolsEnv } from "./types.ts";

/**
 * Pull-based enrichment (outbound Phase 5, PLAN-outbound.md §8). Nothing is enriched because it was
 * found or approved: a daily job sizes the next 7 days from inbox capacity, splits that 40/30/30 across
 * the origins (unused share rolls to the others), and moves only that many approved allocations into
 * `queued`. Only queued businesses go through contacts → verify → comply pre-check → report; anything that
 * can't be sent is `held` with its reason (catch-all and unknown are counted there, never sent).
 */

export const ORIGINS: readonly Origin[] = ["icp", "signal", "local"];

/**
 * Split `total` slots across origins by share, capped by each origin's demand; whatever an origin can't
 * use rolls to the others in proportion to their shares (pure, deterministic, integer).
 */
export function splitCapacity(
  total: number,
  demand: Record<Origin, number>,
  shares: Record<Origin, number>,
): Record<Origin, number> {
  const out: Record<Origin, number> = { icp: 0, signal: 0, local: 0 };
  let left = Math.max(0, Math.floor(total));
  for (let round = 0; left > 0 && round < 20; round++) {
    const open = ORIGINS.filter((o) => out[o] < demand[o]);
    if (!open.length) break;
    const w = open.reduce((s, o) => s + shares[o], 0);
    let given = 0;
    for (const o of open) {
      const want = w > 0 ? Math.floor((left * shares[o]) / w) : 0;
      const take = Math.min(want, demand[o] - out[o]);
      out[o] += take;
      given += take;
    }
    left -= given;
    if (given === 0) {
      // Rounding left a remainder: one at a time, biggest share first.
      const o = [...open].sort(
        (a, b) => shares[b] - shares[a] || ORIGINS.indexOf(a) - ORIGINS.indexOf(b),
      )[0] as Origin;
      out[o]++;
      left--;
    }
  }
  return out;
}

export interface OriginLedgerRow {
  origin: string;
  sends: number;
  paid_gbp: number;
  cost_gbp: number;
}

export interface OriginShares {
  mode: "configured" | "bandit";
  why: string;
  shares: Record<Origin, number>;
  margin_per_gbp: Record<Origin, number | null>;
}

/** Smallest share any origin keeps once the bandit moves the split, so no origin stops learning. */
export const ORIGIN_FLOOR = 0.1;

/**
 * The origin split (PLAN-outbound.md §8): the configured 40/30/30 until EVERY origin has
 * `bandit_after_sends_per_origin` real sends; then each origin keeps a 10% floor and the rest goes in
 * proportion to its margin per £ ((paid − cost) / cost, ledger only, rule 12). If no origin has a
 * positive margin the configured split stays. Pure and deterministic.
 */
export function originShares(
  ledger: OriginLedgerRow[],
  q: Pick<SendRulesConfig["queue"], "origin_split" | "bandit_after_sends_per_origin">,
): OriginShares {
  const row = (o: Origin) =>
    ledger.find((r) => r.origin === o) ?? { origin: o, sends: 0, paid_gbp: 0, cost_gbp: 0 };
  const margin = Object.fromEntries(
    ORIGINS.map((o) => {
      const r = row(o);
      return [o, r.cost_gbp > 0 ? (r.paid_gbp - r.cost_gbp) / r.cost_gbp : null];
    }),
  ) as Record<Origin, number | null>;
  const short = ORIGINS.filter((o) => row(o).sends < q.bandit_after_sends_per_origin);
  if (short.length)
    return {
      mode: "configured",
      why: `waiting for ${q.bandit_after_sends_per_origin} real sends in ${short.join(", ")}`,
      shares: { ...q.origin_split },
      margin_per_gbp: margin,
    };
  const pos = Object.fromEntries(ORIGINS.map((o) => [o, Math.max(0, margin[o] ?? 0)])) as Record<
    Origin,
    number
  >;
  const total = ORIGINS.reduce((s, o) => s + pos[o], 0);
  if (total <= 0)
    return {
      mode: "configured",
      why: "no origin has a positive margin per £ yet",
      shares: { ...q.origin_split },
      margin_per_gbp: margin,
    };
  const free = 1 - ORIGIN_FLOOR * ORIGINS.length;
  const raw = ORIGINS.map((o) => Math.round((ORIGIN_FLOOR + (free * pos[o]) / total) * 1000));
  // Integer thousandths that add to exactly 1000: the remainder goes to the biggest share.
  const big = raw.indexOf(Math.max(...raw));
  raw[big] = (raw[big] ?? 0) + 1000 - raw.reduce((s, x) => s + x, 0);
  return {
    mode: "bandit",
    why: "every origin has enough real sends: split by margin per £ (10% floor each)",
    shares: Object.fromEntries(ORIGINS.map((o, i) => [o, (raw[i] ?? 0) / 1000])) as Record<
      Origin,
      number
    >,
    margin_per_gbp: margin,
  };
}

export interface QueuePlan {
  capacity_per_day: number;
  horizon_days: number;
  in_pipeline: number;
  slots: number;
  waiting: Record<Origin, number>;
  per_origin: Record<Origin, number>;
  split: OriginShares;
  queued: { opportunity_id: string; business_id: string; origin: Origin }[];
}

/** Sizes the next `horizon_days` and moves that many approved allocations to `queued`. */
export async function pullQueue(
  storage: Storage,
  o: { now: Date; cfg?: SendRulesConfig; includeSynthetic?: boolean; dryRun?: boolean },
): Promise<QueuePlan> {
  const cfg = (o.cfg ?? loadSendRulesConfig()).queue;
  const inboxes = (await storage.guardrails.inboxes.list()).filter((i) => i.health !== "paused");
  const perDay = inboxes.reduce((s, i) => s + i.daily_limit, 0);
  const since = "1970-01-01T00:00:00.000Z";
  const busy = (await storage.campaignAllocations.inStates(["queued", "enriched"], since)).filter(
    (a) => o.includeSynthetic || !a.synthetic,
  ).length;
  const slots = Math.max(0, perDay * cfg.horizon_days - busy);
  const waitingRows = (await storage.campaignAllocations.waiting()).filter(
    (a) => o.includeSynthetic || !a.synthetic,
  );
  const byOrigin = new Map<Origin, CampaignAllocation[]>(ORIGINS.map((x) => [x, []]));
  for (const a of waitingRows) byOrigin.get(a.origin as Origin)?.push(a);
  const waiting = Object.fromEntries(
    ORIGINS.map((x) => [x, byOrigin.get(x)?.length ?? 0]),
  ) as Record<Origin, number>;
  const split = originShares(await storage.outboundAccounts.originLedger(), cfg);
  const per = splitCapacity(slots, waiting, split.shares);
  const queued: QueuePlan["queued"] = [];
  for (const origin of ORIGINS)
    for (const a of (byOrigin.get(origin) ?? []).slice(0, per[origin])) {
      // The gate again: an allocation whose campaign was paused or killed since is left alone.
      const g = await checkAllocation(storage, {
        business_id: a.business_id,
        opportunity_id: a.opportunity_id,
        action: "enrich",
      });
      if (!g.allowed) continue;
      if (!o.dryRun)
        await storage.campaignAllocations.setState(a.opportunity_id, a.business_id, "queued", {
          reason: `pull: next ${cfg.horizon_days} days (${origin})`,
          actor: "job:enrich_queue",
          at: o.now.toISOString(),
        });
      queued.push({ opportunity_id: a.opportunity_id, business_id: a.business_id, origin });
    }
  return {
    capacity_per_day: perDay,
    horizon_days: cfg.horizon_days,
    in_pipeline: busy,
    slots,
    waiting,
    per_origin: per,
    split,
    queued,
  };
}

/** The campaign's offer, from the plan Archie approved (each campaign sells one offer). */
export async function offerForAllocation(
  storage: Storage,
  a: CampaignAllocation,
): Promise<string | null> {
  if (!a.plan_id) return null;
  const plan = await storage.plans.get(a.plan_id);
  const c = (plan?.campaigns as PlanCampaign[] | undefined)?.find((x) =>
    x.business_ids.includes(a.business_id),
  );
  return c?.offer_id ?? null;
}

const why = (r: { status: string; failure?: string }) => r.failure ?? r.status;

export type LeadOutcome =
  | { state: "enriched"; report_id: string; offer_id: string; contact_id: string }
  /** D10: a UK company with no business-controlled email, in a campaign that allows letters. */
  | { state: "letter"; task_id: string; offer_id: string; demo_slug: string }
  | { state: "held"; reason: string }
  | { state: "queued"; reason: string };

/**
 * One queued business through contacts → verify → comply pre-check → report. Every step re-checks the
 * allocation; anything that can't be sent ends `held` with its reason (counted on the cockpit).
 */
export async function runQueuedLead(
  env: ToolsEnv,
  a: CampaignAllocation,
  o: { cfg?: SendRulesConfig; offers?: OffersConfig; notice_status?: number | null } = {},
): Promise<LeadOutcome> {
  const s = env.storage;
  const at = () => env.now().toISOString();
  const hold = async (reason: string): Promise<LeadOutcome> => {
    await s.campaignAllocations.setState(a.opportunity_id, a.business_id, "held", {
      reason,
      actor: "job:enrich_queue",
      at: at(),
    });
    return { state: "held", reason };
  };
  const ids = { business_id: a.business_id, opportunity_id: a.opportunity_id };
  // D10: a UK campaign that allows letters writes to the registered office of a company with no
  // business-controlled email; without letters (or an address) that company is held.
  const campaign = await campaignForAllocation(s, a);
  const letters = campaign?.letters_allowed === true && campaign.market === "UK";
  let postal = false;
  if (letters) {
    const ro = await registeredOffice(env, a.business_id);
    postal = !!ro.address && !ro.undeliverable;
  }
  const found = await contactsFindNode(ids, env, {
    ...(o.cfg ? { cfg: o.cfg } : {}),
    letters_allowed: letters,
    has_postal_address: postal,
    ...(campaign?.title_targets ? { title_targets: campaign.title_targets } : {}),
  });
  if (found.status !== "done") return hold(`contacts:${why(found)}`);
  if (found.output.route === "sme_letter" && campaign) {
    const business = await s.vault.businesses.get(found.output.business_id);
    const l = await outboundLetterNode(
      { ...ids, company_name: business?.name ?? found.output.business_id },
      env,
    );
    if (l.status !== "done") return hold(`letter:${why(l)}`);
    await s.campaignAllocations.setState(a.opportunity_id, a.business_id, "enriched", {
      reason: `letter ${l.output.task_id} prepared (dry run: waits for Archie's print batch)`,
      actor: "job:enrich_queue",
      at: at(),
    });
    return {
      state: "letter",
      task_id: l.output.task_id,
      offer_id: campaign.offer_id,
      demo_slug: l.output.demo_slug,
    };
  }
  if (found.output.route !== "email") return hold(`route:${found.output.route}`);
  if (!found.output.chosen) return hold("contacts:none");
  const contact_id = found.output.chosen.contact_id;
  const v = await verifyEmailNode({ ...ids, contact_id }, env, o.cfg ? { cfg: o.cfg } : {});
  if (v.status !== "done") return hold(`verify:${why(v)}`);
  // A simulated check proves nothing: the business stays queued until a real check runs.
  if (v.output.dry_run) return { state: "queued", reason: "verify:dry_run" };
  if (!v.output.sendable) return hold(`verify:${v.output.result}`);
  const offers = o.offers ?? loadOffersConfig();
  const campaignOffer = await offerForAllocation(s, a);
  const nbo = await nextBestOfferNode({ business_id: a.business_id }, env, { offers });
  const offer_id = campaignOffer ?? (nbo.status === "done" ? nbo.output.pick : null);
  if (!offer_id) return hold("offer:none");
  if (!offers.offers.find((x) => x.offer_id === offer_id)?.fulfilment_ready)
    return hold(`offer:not_ready:${offer_id}`);
  const contact = (await s.contacts.forBusiness(found.output.business_id)).find(
    (c) => c.contact_id === contact_id,
  );
  if (!contact) return hold("contacts:none");
  const pre = await precheckContact(s, {
    business_id: a.business_id,
    contact,
    lane: env.lane,
    now: env.now(),
    ...(o.cfg ? { cfg: o.cfg } : {}),
    notice_status: o.notice_status ?? null,
  });
  if (!pre.allow) return hold(`comply:${pre.blocked_by.join(",")}`);
  const r = await reportNode({ ...ids, offer_id, contact_id }, env, {
    ...(o.cfg ? { cfg: o.cfg } : {}),
    offers,
    notice_status: o.notice_status ?? null,
  });
  if (r.status !== "done") return hold(`report:${why(r)}`);
  await s.campaignAllocations.setState(a.opportunity_id, a.business_id, "enriched", {
    reason: `report ${r.output.report_id} (${offer_id})`,
    actor: "job:enrich_queue",
    at: at(),
  });
  return { state: "enriched", report_id: r.output.report_id, offer_id, contact_id };
}

/**
 * Outbound Phase 6: an opt-out (or complaint) holds the business's waiting lead at once, in every
 * campaign: approved, queued or enriched → held, so it's never enriched or sent. Called by the one
 * suppression function. Sent and later states are left as they are (they're history).
 */
export async function holdSuppressed(
  storage: Storage,
  businessId: string,
  o: { source: string; at: string },
): Promise<number> {
  let held = 0;
  for (const a of await storage.campaignAllocations.forBusiness(businessId))
    if (["approved", "queued", "enriched"].includes(a.state)) {
      await storage.campaignAllocations.setState(a.opportunity_id, a.business_id, "held", {
        reason: `suppressed:${o.source}`,
        actor: "suppress",
        at: o.at,
      });
      held++;
    }
  return held;
}

export const LEAD_ENRICH_PLAYBOOK = "lead_enrich";

/** The per-business enrichment task (one per campaign × business, the same one on every resume). */
export async function leadTask(storage: Storage, a: CampaignAllocation): Promise<StoredTask> {
  return insertTaskWithTicket(storage, {
    task_id: crypto.randomUUID(),
    idempotency_key: `lead_enrich:${a.opportunity_id}:${a.business_id}`,
    playbook: LEAD_ENRICH_PLAYBOOK,
    playbook_version: 1,
    revenue_path: "sme_outreach",
    source_ref: `allocation:${a.opportunity_id}:${a.business_id}`,
    lane: "paid_own_use",
    autonomy: "L0",
    status: "running",
    // contacts (≤ 2 finder calls at £0.04) + verify (£0.0063) + report (≤ £0.03): PLAN-outbound.md §10.
    budget_gbp: 0.12,
    revenue_gbp: 0,
    cost_gbp: 0,
    priority: "internal",
    synthetic: a.synthetic,
  });
}

/** Runs up to `max` queued businesses through the pipeline (the scheduled `enrich_queue` job). */
export async function runQueue(
  d: Omit<ToolsEnv, "task" | "run_id" | "synthetic">,
  o: {
    max: number;
    includeSynthetic?: boolean;
    cfg?: SendRulesConfig;
    offers?: OffersConfig;
    /** D11: the Article 14 notice page's live status, checked once per run (absent: named people off). */
    notice_status?: number | null;
  },
): Promise<{ enriched: number; letters: number; held: Record<string, number>; waiting: number }> {
  const rows = (
    await d.storage.campaignAllocations.inStates(["queued"], "1970-01-01T00:00:00.000Z")
  ).filter((a) => o.includeSynthetic || !a.synthetic);
  const held: Record<string, number> = {};
  let enriched = 0;
  let letters = 0;
  let waiting = 0;
  for (const a of rows.slice(0, o.max)) {
    const task = await leadTask(d.storage, a);
    const r = await runQueuedLead({ ...d, task, run_id: task.task_id, synthetic: a.synthetic }, a, {
      ...(o.cfg ? { cfg: o.cfg } : {}),
      ...(o.offers ? { offers: o.offers } : {}),
      ...(o.notice_status !== undefined ? { notice_status: o.notice_status } : {}),
    });
    if (r.state === "enriched") enriched++;
    else if (r.state === "letter") letters++;
    else if (r.state === "held") held[r.reason] = (held[r.reason] ?? 0) + 1;
    else waiting++;
  }
  return { enriched, letters, held, waiting };
}
