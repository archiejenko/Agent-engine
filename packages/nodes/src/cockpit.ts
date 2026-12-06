import { loadDecisionsConfig, loadOffersConfig, loadSendRulesConfig } from "@ae/config";
import type { CampaignAllocation, Origin, PlanCampaign } from "@ae/contracts";
import { canonicalBusinessId } from "@ae/guardrails";
import type { Storage } from "@ae/storage";
import { customerAccount } from "./customers.ts";
import { nextBestOfferNode } from "./next-best-offer.ts";
import { ORIGINS, originShares } from "./queue.ts";
import type { NodeEnv } from "./types.ts";

/**
 * Outbound Phase 7 (PLAN-outbound.md §11 Phase 7, prompt §10–§11): the cockpit's figures.
 *
 * - **Missions = campaigns.** Each shows the funnel TAM → mapped → approved → resolved → contact found →
 *   valid → sent → replied → positive → paid, with the spend recorded at each step.
 * - **Tracks:** icp / signal / local side by side on cost per sendable lead, reply rate and margin per £.
 * - **The CRM row:** every field the prompt lists, read from the records (no CRM table).
 * - **Held items:** one batched card per campaign per day on Needs you, never one per lead.
 * Every figure is counted in code (rule 4). Holdout touches are never counted or shown (rule 22).
 * Nothing here sends, spends or moves an allocation, except the card, which only asks.
 */

export const FUNNEL_STEPS = [
  "tam",
  "mapped",
  "approved",
  "resolved",
  "contact_found",
  "valid",
  "sent",
  "replied",
  "positive",
  "paid",
] as const;
export type FunnelStep = (typeof FUNNEL_STEPS)[number];

export const STEP_LABEL: Record<FunnelStep, string> = {
  tam: "In the registry",
  mapped: "Mapped",
  approved: "Approved",
  resolved: "Resolved",
  contact_found: "Contact found",
  valid: "Address valid",
  sent: "Sent",
  replied: "Replied",
  positive: "Positive",
  paid: "Paid",
};

/** Which funnel step a node's spend belongs to (the step it moves a business into). */
const NODE_STEP: Record<string, FunnelStep> = {
  map_cell: "mapped",
  icp_research: "mapped",
  list_build: "mapped",
  resolve_entity: "resolved",
  contacts_find: "contact_found",
  verify_email: "valid",
  report: "sent",
  next_best_offer: "sent",
  brief: "sent",
  write_message: "sent",
  verify: "sent",
  comply: "sent",
  send: "sent",
  handle_reply: "replied",
  answer_reply: "replied",
};

export interface FunnelRow {
  step: FunnelStep;
  label: string;
  /** Businesses at this step (null: not known, e.g. TAM for a campaign without registry counts). */
  count: number | null;
  /** Real spend recorded at this step (not dry runs). */
  cost_gbp: number;
  /** Simulated spend at this step (dry runs on fakes), shown apart and never added to real money. */
  simulated_gbp: number;
  /** Real spend so far divided by this step's count (null when the count is 0 or unknown). */
  cost_per_gbp: number | null;
}

export interface Mission {
  opportunity_id: string;
  campaign_id: string | null;
  plan_id: string | null;
  origin: Origin | null;
  offer_id: string | null;
  market: string | null;
  cells: { cell_id: string; region_name: string; maps_category: string }[];
  approved_at: string;
  /** Allocations by state (approved, queued, enriched, held, sent, …). */
  states: Record<string, number>;
  funnel: FunnelRow[];
  spend: { real_gbp: number; simulated_gbp: number };
  held: number;
}

const r2 = (x: number) => Math.round(x * 100) / 100;
const r6 = (x: number) => Math.round(x * 1e6) / 1e6;

/** The campaign of a plan that holds these businesses (each campaign sells one offer to one origin). */
async function campaignOf(
  storage: Storage,
  planId: string | null,
  allocations: CampaignAllocation[],
): Promise<PlanCampaign | null> {
  if (!planId) return null;
  const plan = await storage.plans.get(planId);
  const ids = new Set(allocations.map((a) => a.business_id));
  return (
    (plan?.campaigns as PlanCampaign[] | undefined)?.find((c) =>
      c.business_ids.some((b) => ids.has(b)),
    ) ?? null
  );
}

/** One mission: the campaign's funnel, state counts and spend (pure reads). */
export async function missionFor(
  storage: Storage,
  opportunityId: string,
  o: { includeSynthetic?: boolean } = {},
): Promise<Mission | null> {
  const all = (await storage.campaignAllocations.forOpportunity(opportunityId)).filter(
    (a) => o.includeSynthetic || !a.synthetic,
  );
  if (!all.length) return null;
  const planId = all.find((a) => a.plan_id)?.plan_id ?? null;
  const campaign = await campaignOf(storage, planId, all);
  const states: Record<string, number> = {};
  for (const a of all) states[a.state] = (states[a.state] ?? 0) + 1;

  // TAM and mapped come from the campaign's cells; a campaign with no cells (icp, signal) has no
  // registry figure, and its "mapped" is what its origin found.
  let tam: number | null = null;
  let mapped = 0;
  let mappingCost = 0;
  const cells = [];
  for (const c of campaign?.cells ?? []) {
    const cell = await storage.cells.get(c.cell_id);
    cells.push({ cell_id: c.cell_id, region_name: c.region_name, maps_category: c.maps_category });
    if (cell?.registry_count !== null && cell?.registry_count !== undefined)
      tam = (tam ?? 0) + cell.registry_count;
    mapped += cell?.treg_rows ?? 0;
    mappingCost += cell?.cost_gbp ?? 0;
  }
  if (!campaign?.cells.length) mapped = campaign?.business_ids.length ?? all.length;

  const ids = all.map((a) => a.business_id);
  let contactFound = 0;
  let valid = 0;
  for (const id of ids) {
    const contacts = (await storage.contacts.forBusiness(id)).filter((c) => !!c.email);
    if (contacts.length) contactFound++;
    if (contacts.some((c) => c.verify_result === "valid")) valid++;
  }
  const inCampaign = new Set(ids);
  const activity = (await storage.outboundCockpit.campaignActivity(opportunityId, o)).filter((x) =>
    inCampaign.has(x.business_id),
  );

  const counts: Record<FunnelStep, number | null> = {
    tam,
    mapped,
    approved: all.length,
    resolved: ids.filter((id) => !id.startsWith("bz:")).length,
    contact_found: contactFound,
    valid,
    sent: activity.filter((x) => x.sent).length,
    replied: activity.filter((x) => x.replied).length,
    positive: activity.filter((x) => x.positive).length,
    paid: activity.filter((x) => x.paid_gbp > 0).length,
  };

  const real: Record<FunnelStep, number> = Object.fromEntries(
    FUNNEL_STEPS.map((s) => [s, 0]),
  ) as Record<FunnelStep, number>;
  const sim = { ...real };
  real.mapped += mappingCost;
  for (const c of await storage.outboundCockpit.campaignCosts(opportunityId, o)) {
    if (c.business_id && !inCampaign.has(c.business_id)) continue;
    const step = NODE_STEP[(c.node_id ?? "").split("@")[0] as string] ?? "sent";
    if (c.dry_run) sim[step] += c.gbp;
    else real[step] += c.gbp;
  }
  let cumulative = 0;
  const funnel = FUNNEL_STEPS.map((step): FunnelRow => {
    cumulative += real[step];
    const n = counts[step];
    return {
      step,
      label: STEP_LABEL[step],
      count: n,
      cost_gbp: r6(real[step]),
      simulated_gbp: r6(sim[step]),
      cost_per_gbp: n ? r6(cumulative / n) : null,
    };
  });
  const first = all.reduce((m, a) => (a.approved_at < m ? a.approved_at : m), all[0]!.approved_at);
  return {
    opportunity_id: opportunityId,
    campaign_id: campaign?.campaign_id ?? null,
    plan_id: planId,
    origin: (campaign?.origin ?? all[0]?.origin ?? null) as Origin | null,
    offer_id: campaign?.offer_id ?? null,
    market: campaign?.market ?? null,
    cells,
    approved_at: first,
    states,
    funnel,
    spend: {
      real_gbp: r6(FUNNEL_STEPS.reduce((s, x) => s + real[x], 0)),
      simulated_gbp: r6(FUNNEL_STEPS.reduce((s, x) => s + sim[x], 0)),
    },
    held: states.held ?? 0,
  };
}

/** Every mission (campaign), newest approval first. */
export async function missions(
  storage: Storage,
  o: { includeSynthetic?: boolean } = {},
): Promise<Mission[]> {
  const out: Mission[] = [];
  for (const c of await storage.outboundCockpit.campaigns(o)) {
    const m = await missionFor(storage, c.opportunity_id, o);
    if (m) out.push(m);
  }
  return out;
}

export interface Track {
  origin: Origin;
  allocated: number;
  sendable: number;
  sends: number;
  replies: number;
  positive: number;
  spend_gbp: number;
  paid_gbp: number;
  /** Real spend on the origin's allocated businesses ÷ its sendable leads. */
  cost_per_sendable_gbp: number | null;
  /** Replies (not bounces or auto-replies) ÷ real sends. */
  reply_rate: number | null;
  /** (money in − spend) ÷ spend, from the ledger (the same figure the origin bandit reads). */
  margin_per_gbp: number | null;
  /** The share of send capacity this origin gets now, and why. */
  share: number;
}

/** The tracks view: icp / signal / local side by side (real rows only). */
export async function tracks(
  storage: Storage,
): Promise<{ tracks: Track[]; split_mode: string; split_why: string }> {
  const t = await storage.outboundCockpit.tracks();
  const ledger = await storage.outboundAccounts.originLedger();
  const split = originShares(ledger, loadSendRulesConfig().queue);
  return {
    split_mode: split.mode,
    split_why: split.why,
    tracks: ORIGINS.map((origin) => {
      const row = t.find((x) => x.origin === origin);
      const led = ledger.find((x) => x.origin === origin);
      const spend = row?.spend_gbp ?? 0;
      const sendable = row?.sendable ?? 0;
      const sends = row?.sends ?? 0;
      return {
        origin,
        allocated: row?.allocated ?? 0,
        sendable,
        sends,
        replies: row?.replies ?? 0,
        positive: row?.positive ?? 0,
        spend_gbp: spend,
        paid_gbp: led?.paid_gbp ?? 0,
        cost_per_sendable_gbp: sendable ? r6(spend / sendable) : null,
        reply_rate: sends ? Math.round(((row?.replies ?? 0) / sends) * 1000) / 1000 : null,
        margin_per_gbp:
          split.margin_per_gbp[origin] === null
            ? null
            : Math.round((split.margin_per_gbp[origin] as number) * 1000) / 1000,
        share: split.shares[origin],
      };
    }),
  };
}

export interface CrmDetail {
  business_id: string;
  name: string | null;
  market: string | null;
  region: string | null;
  cells: { cell_id: string; rating: number | null; review_count: number | null }[];
  /** Maps rank isn't recorded by any connected source yet (Local Falcon is Phase 8). */
  maps_rank: null;
  origins: { first_found_by: string | null; also_seen_by: string[] };
  signals: { definition_id: string; value: string | null; source_id: string | null; at: string }[];
  contacts: {
    contact_id: string;
    kind: string;
    email: string | null;
    source_id: string;
    provider: string | null;
    verify_result: string | null;
    verified_at: string | null;
  }[];
  offers: {
    scores: { offer_id: string; score: number; ready: boolean }[];
    pick: string | null;
    why: string;
  };
  campaigns: { opportunity_id: string; origin: string; state: string; cell_id: string | null }[];
  last_touch_at: string | null;
  /** expected_gbp is ASSUMED (plan prior × price); real_gbp is from the sales ledger. */
  value: { expected_gbp: number | null; real_gbp: number };
  spent_gbp: number;
}

/**
 * The CRM row's outbound fields (prompt §10). Read only; agents never set a stage. Holdout touches are
 * left out of `last_touch_at` (rule 22).
 */
export async function crmDetail(
  storage: Storage,
  rawId: string,
  o: { now: Date },
): Promise<CrmDetail> {
  const id = canonicalBusinessId(rawId);
  const biz = await storage.vault.businesses.get(id);
  const members = await storage.cellMembers.forBusiness(id);
  const origins = (await storage.vault.origins.forBusiness(id)).sort((a, b) =>
    a.first_seen_at.localeCompare(b.first_seen_at),
  );
  const env = { storage, now: () => o.now } as unknown as NodeEnv;
  const nbo = await nextBestOfferNode({ business_id: id }, env, { offers: loadOffersConfig() });
  const allocations = await storage.campaignAllocations.forBusiness(id);
  const touches = (await storage.touches.forBusiness(id)).filter(
    (t) => !t.holdout && !t.synthetic && t.sent_at,
  );
  const account = await customerAccount(storage, id, { now: o.now });
  // Expected value: the approved campaign's P(paid) × its offer's price (both ASSUMED until outcomes).
  let expected: number | null = null;
  const live = allocations.find((a) => !a.synthetic);
  if (live) {
    const campaign = await campaignOf(storage, live.plan_id, [live]);
    const price = loadOffersConfig().offers.find(
      (x) => x.offer_id === campaign?.offer_id,
    )?.price_gbp;
    if (campaign && price) expected = r2(campaign.expected.p_paid * price);
  }
  return {
    business_id: id,
    name: biz?.name ?? null,
    market: biz?.market ?? null,
    region: biz?.region ?? null,
    cells: members.map((m) => ({
      cell_id: m.cell_id,
      rating: m.rating,
      review_count: m.review_count,
    })),
    maps_rank: null,
    origins: {
      first_found_by: origins[0]?.origin ?? null,
      also_seen_by: origins.slice(1).map((x) => x.origin),
    },
    signals: (await storage.originSignals.listFor(id)).map((s) => ({
      definition_id: s.definition_id,
      value: s.untrusted ? null : s.value,
      source_id: s.source_id,
      at: s.observed_at,
    })),
    contacts: (await storage.contacts.forBusiness(id)).map((c) => ({
      contact_id: c.contact_id,
      kind: c.kind,
      email: c.email,
      source_id: c.source_id,
      provider: c.provider ?? null,
      verify_result: c.verify_result ?? null,
      verified_at: c.verified_at ?? null,
    })),
    offers:
      nbo.status === "done"
        ? {
            scores: nbo.output.scores.map((s) => ({
              offer_id: s.offer_id,
              score: s.score,
              ready: s.ready,
            })),
            pick: nbo.output.pick,
            why: nbo.output.why,
          }
        : { scores: [], pick: null, why: "not scored" },
    campaigns: allocations
      .filter((a) => !a.synthetic)
      .map((a) => ({
        opportunity_id: a.opportunity_id,
        origin: a.origin,
        state: a.state,
        cell_id: a.cell_id,
      })),
    last_touch_at:
      touches
        .map((t) => t.sent_at as string)
        .sort()
        .at(-1) ?? null,
    value: {
      expected_gbp: expected,
      real_gbp: account.lifetime_value_gbp,
    },
    spent_gbp: (await storage.outboundCockpit.businessSpend(id)).real_gbp,
  };
}

/** How a held reason is grouped on the batched card. Pure. */
export function heldGroup(
  reason: string,
): "quarantine" | "address" | "compliance" | "suppressed" | "other" {
  if (/quarantin/.test(reason)) return "quarantine";
  if (/^not_verified:|catch|unknown|^no_contact/.test(reason)) return "address";
  if (/^comply:|^route:|^no_lia|named/.test(reason)) return "compliance";
  if (/^suppressed:/.test(reason)) return "suppressed";
  return "other";
}

export const HELD_TYPE = "outbound_held";

/**
 * One batched card per campaign per day for its held items (quarantine, catch-alls, compliance blocks):
 * never one card per lead. A campaign with a card still open gets no second one. The card only asks:
 * "keep" (safe default) changes nothing; "release" lets the held businesses go back to the pool. It is
 * resolved only through /api/decisions/:id/decide.
 */
export async function openHeldCards(
  storage: Storage,
  o: { now: Date; deadlineHours?: number },
): Promise<{ opened: string[] }> {
  const day = o.now.toISOString().slice(0, 10);
  const open = await storage.decisions.list({ status: "open", type: HELD_TYPE, limit: 500 });
  const opened: string[] = [];
  for (const c of await storage.outboundCockpit.campaigns()) {
    const held = await storage.outboundCockpit.heldFor(c.opportunity_id);
    if (!held.length) continue;
    if (open.some((d) => d.source_ref.startsWith(`held:${c.opportunity_id}:`))) continue;
    const ref = `held:${c.opportunity_id}:${day}`;
    if (await storage.decisions.openFor(HELD_TYPE, ref)) continue;
    const groups: Record<string, number> = {};
    const reasons: Record<string, number> = {};
    for (const h of held) {
      const g = heldGroup(h.reason);
      groups[g] = (groups[g] ?? 0) + 1;
      reasons[h.reason] = (reasons[h.reason] ?? 0) + 1;
    }
    const parts = Object.entries(groups)
      .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
      .map(([g, n]) => `${n} ${g}`);
    await storage.decisions.open({
      type: HELD_TYPE,
      source_ref: ref,
      summary: `Campaign ${c.opportunity_id}: ${held.length} held (${parts.join(", ")}). None of them will be contacted.`,
      money_at_stake_gbp: 0,
      money_kind: "none",
      options: [
        {
          key: "keep",
          label: "Keep them held",
          effect: "Nothing changes. They stay in the campaign and are never contacted.",
        },
        {
          key: "release",
          label: "Release them",
          effect:
            "They leave this campaign and can be planned again later. Spends nothing, sends nothing.",
        },
      ],
      recommended: "keep",
      safe_default: "keep",
      deadline: new Date(
        o.now.getTime() +
          (o.deadlineHours ?? loadDecisionsConfig().deadline_hours[HELD_TYPE] ?? 72) * 3_600_000,
      ).toISOString(),
      context: {
        opportunity_id: c.opportunity_id,
        day,
        groups,
        reasons,
        business_ids: held.map((h) => h.business_id),
      },
      synthetic: false,
    });
    opened.push(ref);
  }
  return { opened };
}
