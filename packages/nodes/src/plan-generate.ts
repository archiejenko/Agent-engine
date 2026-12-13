import {
  type DecisionsConfig,
  loadAllocatorConfig,
  loadDecisionsConfig,
  loadMappingConfig,
  loadModelsConfig,
  loadOffersConfig,
  loadOriginsConfig,
  loadPlanConfig,
  loadSendRulesConfig,
  type MappingConfig,
  type PlanConfig,
  rawOpportunity1Signal,
  type SendRulesConfig,
} from "@ae/config";
import type {
  Market,
  NodeResult,
  OfferDefinition,
  OffersConfig,
  PlanCampaign,
  PlanCampaignCell,
} from "@ae/contracts";
import { corporateTypes } from "@ae/guardrails";
import type { CellMember, DecisionRow, Storage, StoredCell } from "@ae/storage";
import { businessDomain } from "./contacts.ts";
import { memberSignals } from "./market-map.ts";
import { titleTargetsFor } from "./origins.ts";
import { done, failed, type NodeEnv } from "./types.ts";

/**
 * `plan_generate@1` (outbound Phase 3, PLAN-outbound.md §9). Deterministic: no model, every figure in
 * code (rule 4). Ranks mapped cells × ready offers by expected margin, groups the best into stage-1 test
 * campaigns (one per market × offer × origin), and opens ONE `outbound_plan` decision with the campaigns
 * as sub-cards plus one record-only capacity card. Nothing is allocated here: only Archie's recorded
 * approval through /api/decisions/:id/decide creates `campaign_allocations` (infra/outbound-plan.ts).
 *
 * Expected margin of a cell for an offer (per §9, ASSUMED rates, rule 23):
 *   eligible × P(paid) × (price − cost_to_serve) − eligible × cost_per_lead
 * where eligible = mapped members that fit the offer's triggers, have an email that isn't free-mail, are
 * a matched company when UK (sole traders get letters, never cold email), and aren't in a campaign yet;
 * P(paid) is the mean of the ranking prior (allocator.json, Beta(1,299)).
 */

export const PLAN_TYPE = "outbound_plan";
export const CAPACITY_TYPE = "outbound_capacity";

const r2 = (n: number) => Math.round(n * 100) / 100;
const r4 = (n: number) => Math.round(n * 10000) / 10000;

export const hashOf = async (v: unknown): Promise<string> =>
  [
    ...new Uint8Array(
      await crypto.subtle.digest("SHA-256", new TextEncoder().encode(JSON.stringify(v))),
    ),
  ]
    .map((x) => x.toString(16).padStart(2, "0"))
    .join("");

/** What a rejection is pinned to: the cell's measurements, not when it was mapped. */
export const cellDataHash = (c: StoredCell) =>
  hashOf({
    rows: c.treg_rows,
    with_email: c.treg_with_email,
    fit: Object.fromEntries(Object.entries(c.offer_fit).sort()),
    densities: Object.fromEntries(Object.entries(c.densities).sort()),
  }).then((h) => h.slice(0, 16));

/**
 * Decision D10: a UK matched company with no business-controlled email (none on its listing, or only
 * free-mail) can only be written to by letter, at its registered office.
 */
export const isLetterMember = (m: CellMember, market: Market) =>
  market === "UK" && m.registry_match && (!m.has_email || m.free_mail);

/**
 * Members of a cell a campaign for this offer may allocate: an email address on a business-controlled
 * domain (UK: a matched company; US, decision D10: the business's own published address counts, even
 * free-mail), or (UK, when letters are allowed for the offer) a matched company to write to by letter.
 */
export function eligibleMembers(
  members: CellMember[],
  market: Market,
  offer: OfferDefinition,
  s: MappingConfig["signals"],
  taken: Set<string>,
  o: { letters?: boolean } = {},
): CellMember[] {
  return members
    .filter(
      (m) =>
        ((m.has_email &&
          (!m.free_mail || market === "US") &&
          (market === "US" || m.registry_match)) ||
          (o.letters === true && isLetterMember(m, market))) &&
        !taken.has(m.business_id) &&
        offer.trigger_signals.some((t) => memberSignals(m, s).has(t)),
    )
    .sort((a, b) => a.business_id.localeCompare(b.business_id));
}

/** D10: letters are allowed for this offer in this market (UK only, and only when switched on). */
export const lettersFor = (i: Pick<PlanInputs, "letters">, market: Market, offerId: string) =>
  market === "UK" && i.letters?.allowed === true && i.letters.offers.includes(offerId);

export const pPaid = () => {
  const p = loadAllocatorConfig().ranking.prior;
  return p.alpha / (p.alpha + p.beta);
};

export const priceGbp = (o: OfferDefinition, market: Market, usdToGbp: number) =>
  market === "UK"
    ? (o.price_gbp ?? 0)
    : o.price_usd !== null
      ? o.price_usd * usdToGbp
      : (o.price_gbp ?? 0);

export const costPerLead = (o: OfferDefinition, p: PlanConfig) => {
  const c = p.cost_per_lead_gbp;
  return r4(
    c.contacts_find +
      c.verify_email +
      (o.uses_rank ? c.report_rank : c.report_no_rank) +
      c.write +
      c.send,
  );
};

/** Expected margin of `n` eligible businesses for an offer. */
export const marginFor = (n: number, unitValue: number, cpl: number, p: number) =>
  r2(n * p * unitValue - n * cpl);

export interface RankedArm {
  cell: StoredCell;
  offer: OfferDefinition;
  eligible: CellMember[];
  margin_gbp: number;
  data_hash: string;
}

export interface PlanInputs {
  cells: { cell: StoredCell; members: CellMember[] }[];
  offers: OffersConfig;
  mapping: MappingConfig;
  plan: PlanConfig;
  usdToGbp: number;
  pPaid: number;
  taken: Set<string>;
  liveArms: number;
  /** cell_id|offer_id → data hashes rejected within the cooldown. */
  rejected: Map<string, Set<string>>;
  /**
   * Outbound Phase 5: the signal origin. Its businesses join opportunity #1's signed signal version
   * (`target`); absent until Archie has signed it, so no signal campaign is proposed before then.
   */
  signal?: { target: { opportunity_id: string; version: number }; business_ids: string[] } | null;
  /** Decision D10: whether a UK campaign may write letters (send-rules.json `letters`). */
  letters?: SendRulesConfig["letters"];
  /**
   * Core build Phase 4: the ICP origin. ICPs whose idea ticket Archie approved and whose list is built
   * (ticket done), with the listed businesses still free to allocate. One campaign each, at most.
   */
  icps?: IcpCandidate[];
  /** The offer ICP campaigns sell (origins.json `icp_research.idea_offer_id`). */
  icpOfferId?: string;
}

export interface IcpCandidate {
  segment_id: string;
  market: Market;
  business_ids: string[];
  title_targets?: PlanCampaign["title_targets"];
}

/** Rank every mapped cell × ready offer (pure, deterministic). */
export async function rankArms(i: PlanInputs): Promise<RankedArm[]> {
  const out: RankedArm[] = [];
  for (const { cell, members } of i.cells) {
    if (!cell.mapped_at) continue;
    const hash = await cellDataHash(cell);
    for (const offer of i.offers.offers.filter((o) => o.fulfilment_ready)) {
      if (i.rejected.get(`${cell.cell_id}|${offer.offer_id}`)?.has(hash)) continue;
      const eligible = eligibleMembers(members, cell.market, offer, i.mapping.signals, i.taken, {
        letters: lettersFor(i, cell.market, offer.offer_id),
      });
      if (!eligible.length) continue;
      const value = priceGbp(offer, cell.market, i.usdToGbp) - offer.cost_to_serve_gbp;
      const margin = marginFor(eligible.length, value, costPerLead(offer, i.plan), i.pPaid);
      if (margin <= i.plan.min_margin_gbp) continue;
      out.push({ cell, offer, eligible, margin_gbp: margin, data_hash: hash });
    }
  }
  return out.sort(
    (a, b) =>
      b.margin_gbp - a.margin_gbp ||
      a.cell.cell_id.localeCompare(b.cell.cell_id) ||
      a.offer.offer_id.localeCompare(b.offer.offer_id),
  );
}

/** Group the best arms into campaigns within the arms cap and the stage-1 size (pure). */
export async function buildCampaigns(arms: RankedArm[], i: PlanInputs): Promise<PlanCampaign[]> {
  const room = Math.max(0, i.plan.arms_cap - i.liveArms);
  const groups = new Map<string, RankedArm[]>();
  let used = 0;
  for (const a of arms) {
    if (used >= room) break;
    const key = `${a.cell.market}|${a.offer.offer_id}|local`;
    if (!groups.has(key) && groups.size >= i.plan.max_campaigns) continue;
    groups.set(key, [...(groups.get(key) ?? []), a]);
    used++;
  }
  const out: PlanCampaign[] = [];
  const signal = await signalCampaign(i, room - used);
  if (signal) {
    out.push(signal);
    used++;
  }
  for (const icp of i.icps ?? []) {
    const c = await icpCampaign(i, icp, room - used);
    if (!c) continue;
    out.push(c);
    used++;
  }
  for (const [key, group] of groups) {
    const [market, offerId] = key.split("|") as [Market, string];
    const offer = group[0]?.offer as OfferDefinition;
    const chosen: string[] = [];
    const cells: PlanCampaignCell[] = [];
    for (const a of group) {
      const left = i.plan.stage_test_sends - chosen.length;
      if (left <= 0) break;
      const ids = a.eligible.map((m) => m.business_id).filter((id) => !chosen.includes(id));
      const take = ids.slice(0, left);
      if (!take.length) continue;
      chosen.push(...take);
      cells.push({
        cell_id: a.cell.cell_id,
        region_name: a.cell.region_name,
        maps_category: a.cell.maps_category,
        data_hash: a.data_hash,
        eligible: a.eligible.length,
        allocated: take.length,
        burn_share: a.cell.treg_rows > 0 ? r4(take.length / a.cell.treg_rows) : 0,
        margin_gbp: a.margin_gbp,
      });
    }
    if (!cells.length) continue;
    const letters = lettersFor(i, market, offerId);
    const letterIds = new Set(
      group.flatMap((a) =>
        a.eligible.filter((m) => isLetterMember(m, market)).map((m) => m.business_id),
      ),
    );
    out.push(
      campaignFigures(
        {
          campaign_id: `cmp_${market.toLowerCase()}_${offerId}_local_${(
            await hashOf(cells.map((c) => c.cell_id))
          ).slice(0, 8)}`,
          market,
          offer,
          cells,
          business_ids: chosen,
          letter_only: letters ? chosen.filter((id) => letterIds.has(id)).length : 0,
          ...(letters ? { letters_allowed: true } : {}),
          ...(market === "US" ? { title_targets: titleTargetsFor(null, undefined, "US") } : {}),
        },
        i,
      ),
    );
  }
  return out;
}

/**
 * The signal-origin campaign (outbound Phase 5): businesses whose verified facts showed a trigger, joining
 * opportunity #1's signed signal version, selling web_build. One arm (no cells), within the arms cap and
 * the stage-1 size; only when its expected margin is positive.
 */
export async function signalCampaign(
  i: PlanInputs,
  armsLeft: number,
): Promise<PlanCampaign | null> {
  if (!i.signal || armsLeft <= 0) return null;
  const offer = i.offers.offers.find((o) => o.offer_id === "web_build" && o.fulfilment_ready);
  if (!offer) return null;
  const ids = i.signal.business_ids
    .filter((id) => !i.taken.has(id))
    .slice(0, i.plan.stage_test_sends);
  if (!ids.length) return null;
  const value = priceGbp(offer, "UK", i.usdToGbp) - offer.cost_to_serve_gbp;
  if (marginFor(ids.length, value, costPerLead(offer, i.plan), i.pPaid) <= i.plan.min_margin_gbp)
    return null;
  return campaignFigures(
    {
      campaign_id: `cmp_uk_${offer.offer_id}_signal_${(await hashOf(ids)).slice(0, 8)}`,
      market: "UK",
      offer,
      cells: [],
      business_ids: ids,
      letter_only: 0,
      origin: "signal",
      target: i.signal.target,
    },
    i,
  );
}

/**
 * An ICP-origin campaign (core build Phase 4): the businesses an approved ICP's list found, selling the
 * configured offer. One arm (no cells), within the arms cap and the stage-1 size; only when its expected
 * margin is positive. Nothing is allocated until Archie approves the plan card.
 */
export async function icpCampaign(
  i: PlanInputs,
  icp: IcpCandidate,
  armsLeft: number,
): Promise<PlanCampaign | null> {
  if (armsLeft <= 0) return null;
  const offer = i.offers.offers.find((o) => o.offer_id === i.icpOfferId && o.fulfilment_ready);
  if (!offer) return null;
  const ids = icp.business_ids.filter((id) => !i.taken.has(id)).slice(0, i.plan.stage_test_sends);
  if (!ids.length) return null;
  const value = priceGbp(offer, icp.market, i.usdToGbp) - offer.cost_to_serve_gbp;
  if (marginFor(ids.length, value, costPerLead(offer, i.plan), i.pPaid) <= i.plan.min_margin_gbp)
    return null;
  return campaignFigures(
    {
      campaign_id: `cmp_${icp.market.toLowerCase()}_${offer.offer_id}_icp_${(
        await hashOf([icp.segment_id, ...ids])
      ).slice(0, 8)}`,
      market: icp.market,
      offer,
      cells: [],
      business_ids: ids,
      letter_only: 0,
      origin: "icp",
      ...(icp.title_targets ? { title_targets: icp.title_targets } : {}),
    },
    i,
  );
}

/**
 * ICP candidates: idea tickets for ICPs (subject "icp:<segment>") that are done (Archie approved them and
 * the list was built), with their listed businesses that have their own web domain and aren't taken.
 */
export async function icpInputs(
  storage: Storage,
  taken: Set<string>,
  includeSynthetic: boolean,
): Promise<IcpCandidate[]> {
  const out: IcpCandidate[] = [];
  const segs = new Map((await storage.icps.list()).map((x) => [x.segment_id, x]));
  const done = await storage.tickets.list({
    type: "idea",
    status: ["done"],
    subjectPrefix: "icp:",
    includeSynthetic,
    limit: 50,
  });
  for (const t of done.sort((a, b) => a.ticket_id.localeCompare(b.ticket_id))) {
    if (!t.approved_at) continue; // only an ICP Archie approved
    const segmentId = (t.subject_ref as string).slice("icp:".length);
    const seg = segs.get(segmentId);
    if (!seg || (seg.synthetic && !includeSynthetic)) continue;
    const ids: string[] = [];
    for (const id of await storage.vault.origins.withSource(`icp:${segmentId}`, {
      includeSynthetic,
    })) {
      if (taken.has(id)) continue;
      if (!(await businessDomain(storage, id))) continue;
      ids.push(id);
    }
    if (!ids.length) continue;
    const draft = (seg.filters as { campaign?: { title_targets?: PlanCampaign["title_targets"] } })
      .campaign;
    out.push({
      segment_id: segmentId,
      market: (seg.market === "US" ? "US" : "UK") as Market,
      business_ids: ids,
      ...(draft?.title_targets ? { title_targets: draft.title_targets } : {}),
    });
  }
  return out;
}

/** Every figure on a campaign card, from its businesses (also re-run after an edit). */
export function campaignFigures(
  c: {
    campaign_id: string;
    market: Market;
    offer: OfferDefinition;
    cells: PlanCampaignCell[];
    business_ids: string[];
    letter_only: number;
    version?: number;
    edited?: PlanCampaign["edited"];
    origin?: PlanCampaign["origin"];
    target?: PlanCampaign["target"];
    letters_allowed?: boolean;
    title_targets?: PlanCampaign["title_targets"];
  },
  i: Pick<PlanInputs, "plan" | "usdToGbp" | "pPaid">,
): PlanCampaign {
  const n = c.business_ids.length;
  const cpl = costPerLead(c.offer, i.plan);
  const unit = priceGbp(c.offer, c.market, i.usdToGbp) - c.offer.cost_to_serve_gbp;
  const sendCost = n * (i.plan.cost_per_lead_gbp.write + i.plan.cost_per_lead_gbp.send);
  const total = n * cpl;
  const rr = i.plan.reply_rate_range;
  const sales = n * i.pPaid;
  const perDay = Math.ceil(n / i.plan.stage_days);
  const margin = marginFor(n, unit, cpl, i.pPaid);
  const paybackSales = unit > 0 ? Math.ceil(total / unit) : null;
  return {
    campaign_id: c.campaign_id,
    version: c.version ?? 1,
    market: c.market,
    offer_id: c.offer.offer_id,
    origin: c.origin ?? "local",
    channel: "email",
    cells: c.cells,
    business_ids: c.business_ids,
    allocation: n,
    letter_only: c.letter_only,
    ...(c.letters_allowed ? { letters_allowed: true } : {}),
    ...(c.title_targets ? { title_targets: c.title_targets } : {}),
    cost: {
      per_lead_gbp: cpl,
      enrichment_gbp: r2(total - sendCost),
      send_gbp: r2(sendCost),
      total_gbp: r2(total),
    },
    expected: {
      p_paid: r4(i.pPaid),
      replies: { low: r2(n * rr.low), mid: r2(n * rr.mid), high: r2(n * rr.high) },
      sales: { low: 0, mid: r2(sales), high: r2(sales * 3) },
      margin_gbp: margin,
      payback:
        paybackSales === null
          ? "never at this price"
          : `${paybackSales} sale${paybackSales === 1 ? "" : "s"} cover${paybackSales === 1 ? "s" : ""} the test`,
    },
    capacity: {
      sends_per_day: perDay,
      inboxes_needed: Math.ceil(perDay / i.plan.capacity.sends_per_inbox_per_day),
    },
    stage_gate: {
      sends: i.plan.stage_test_sends,
      spend_cap_gbp: r2(Math.max(total * 1.5, 1)),
      pass: i.plan.stage_gate.pass,
      kill: i.plan.stage_gate.kill,
    },
    assumed: true,
    ...(c.target ? { target: c.target } : {}),
    edited: c.edited ?? null,
  };
}

export interface PlanResult {
  plan_id: string | null;
  campaigns: PlanCampaign[];
  decision: DecisionRow | null;
  capacity: DecisionRow | null;
  reason: string;
}

/** Gathers the inputs from storage (everything the plan depends on). */
export async function planInputs(
  storage: Storage,
  o: { now?: Date; includeSynthetic?: boolean; sendRules?: SendRulesConfig } = {},
): Promise<PlanInputs> {
  const plan = loadPlanConfig();
  const now = o.now ?? new Date();
  const since = new Date(now.getTime() - plan.rejection_cooldown_days * 86_400_000).toISOString();
  const offers = loadOffersConfig();
  const cells = [];
  const rejected = new Map<string, Set<string>>();
  for (const cell of await storage.cells.list({ includeSynthetic: o.includeSynthetic ?? false })) {
    if (!cell.mapped_at) continue;
    const members = (await storage.cellMembers.forCell(cell.cell_id)).filter(
      (m) => o.includeSynthetic || !m.synthetic,
    );
    cells.push({ cell, members });
    for (const of of offers.offers) {
      const rs = await storage.rejections.since(cell.cell_id, of.offer_id, since);
      if (rs.length)
        rejected.set(`${cell.cell_id}|${of.offer_id}`, new Set(rs.map((r) => r.data_hash)));
    }
  }
  const arms = await storage.campaignAllocations.liveArms();
  const taken = await storage.campaignAllocations.taken();
  return {
    signal: await signalInputs(storage, taken, o.includeSynthetic ?? false),
    icps: await icpInputs(storage, taken, o.includeSynthetic ?? false),
    icpOfferId: loadOriginsConfig().icp_research.idea_offer_id,
    cells,
    offers,
    mapping: loadMappingConfig(),
    plan,
    usdToGbp: loadModelsConfig().usd_to_gbp,
    pPaid: pPaid(),
    taken,
    liveArms: new Set(arms.map((a) => `${a.origin}|${a.cell_id}|${a.opportunity_id}`)).size,
    rejected,
    letters: (o.sendRules ?? loadSendRulesConfig()).letters,
  };
}

const LIVE_OPP = new Set(["approved", "running", "scaled"]);

/**
 * The signal origin's candidates: UK companies with a `signal` origin row, a corporate company type and an
 * own web domain, not yet in a campaign; and opportunity #1's signal version, only once it's signed.
 */
export async function signalInputs(
  storage: Storage,
  taken: Set<string>,
  includeSynthetic: boolean,
): Promise<PlanInputs["signal"]> {
  const raw = rawOpportunity1Signal() as { opportunity_id: string; version: number };
  const opp = await storage.portfolio.opportunities.get(raw.opportunity_id, raw.version);
  if (!opp || !LIVE_OPP.has(opp.status) || !opp.approval_id) return null;
  if (opp.synthetic && !includeSynthetic) return null;
  const types = corporateTypes();
  const ids: string[] = [];
  for (const id of await storage.vault.origins.withOrigin("signal", { includeSynthetic })) {
    if (!/^gb-ch:/.test(id) || taken.has(id)) continue;
    const b = await storage.vault.businesses.get(id);
    if (!b || !types.includes((b.company_type ?? "").toLowerCase())) continue;
    if (!(await businessDomain(storage, id))) continue;
    ids.push(id);
  }
  return {
    target: { opportunity_id: raw.opportunity_id, version: raw.version },
    business_ids: ids,
  };
}

/**
 * Runs the generator and opens the cards. Idempotent: the same inputs give the same plan id, and while a
 * plan is still waiting for Archie no second one is opened.
 */
export async function planGenerate(
  storage: Storage,
  o: {
    now?: Date;
    includeSynthetic?: boolean;
    dcfg?: DecisionsConfig;
    /** A simulator run (rule 10): the plan and its cards are synthetic whatever the cells are. */
    synthetic?: boolean;
    /** D10: the send rules (letters); default from send-rules.json. */
    sendRules?: SendRulesConfig;
  } = {},
): Promise<PlanResult> {
  const now = o.now ?? new Date();
  const open = await storage.plans.open();
  if (open) {
    const d = open.decision_id ? await storage.decisions.get(open.decision_id) : null;
    if (d?.status === "open")
      return {
        plan_id: open.plan_id,
        campaigns: open.campaigns as PlanCampaign[],
        decision: d,
        capacity: await storage.decisions.openFor(CAPACITY_TYPE, `capacity:${open.plan_id}`),
        reason: "a plan is already waiting for you",
      };
  }
  const inputs = await planInputs(storage, o);
  const campaigns = await buildCampaigns(await rankArms(inputs), inputs);
  if (!campaigns.length)
    return {
      plan_id: null,
      campaigns: [],
      decision: null,
      capacity: null,
      reason:
        inputs.liveArms >= inputs.plan.arms_cap
          ? `the arms cap (${inputs.plan.arms_cap}) is full`
          : "no mapped cell has eligible businesses with a positive expected margin",
    };
  const inputsHash = await hashOf({
    plan: inputs.plan.version,
    offers: inputs.offers.version,
    campaigns: campaigns.map((c) => [
      c.campaign_id,
      c.business_ids,
      c.cells.map((x) => x.data_hash),
    ]),
  });
  const planId = `plan_${inputsHash.slice(0, 16)}`;
  const existing = await storage.plans.get(planId);
  if (existing)
    return {
      plan_id: planId,
      campaigns: existing.campaigns as PlanCampaign[],
      decision: existing.decision_id ? await storage.decisions.get(existing.decision_id) : null,
      capacity: null,
      reason: "this plan was already proposed",
    };
  const synthetic =
    o.synthetic === true ||
    inputs.cells.some(
      (c) =>
        c.cell.synthetic &&
        campaigns.some((x) => x.cells.some((y) => y.cell_id === c.cell.cell_id)),
    );
  const dcfg = o.dcfg ?? loadDecisionsConfig();
  const deadline = (type: string) =>
    new Date(now.getTime() + (dcfg.deadline_hours[type] ?? 168) * 3_600_000).toISOString();
  const total = r2(campaigns.reduce((s, c) => s + c.cost.total_gbp, 0));
  const businesses = campaigns.reduce((s, c) => s + c.allocation, 0);
  const decision = await storage.decisions.open({
    type: PLAN_TYPE,
    source_ref: `plan:${planId}`,
    summary:
      `Outbound plan: ${campaigns.length} test campaign${campaigns.length === 1 ? "" : "s"}, ` +
      `${businesses} businesses, about £${total.toFixed(2)} to enrich and write (assumed rates). ` +
      "Approve, edit or leave out each campaign. Nothing is touched until you approve.",
    money_at_stake_gbp: total,
    // Per-lead rates are config placeholders until measured (rule 23): the figure is assumed.
    money_kind: campaigns.some((c) => c.assumed) ? "assumed" : "estimated",
    options: [
      {
        key: "approve",
        label: "Approve the campaigns",
        effect:
          "Allocates exactly the listed businesses to each campaign you keep (edits narrow it). Sends stay dry-run until live mode; the first 50 real sends still come to you one by one.",
      },
      {
        key: "reject",
        label: "Reject the plan",
        effect:
          "Nothing is allocated or spent. These cell × offer pairs aren't proposed again for 30 days unless their data changes.",
      },
    ],
    recommended: "approve",
    safe_default: "reject",
    deadline: deadline(PLAN_TYPE),
    context: { plan_id: planId, campaigns: campaigns.map((c) => c.campaign_id) },
    synthetic,
  });
  await storage.plans.put({
    plan_id: planId,
    inputs_hash: inputsHash,
    campaigns,
    decision_id: decision.id,
    status: "proposed",
    synthetic,
    created_at: now.toISOString(),
  });
  const capacity = await openCapacityCard(storage, planId, campaigns, {
    now,
    synthetic,
    deadline: deadline(CAPACITY_TYPE),
  });
  return { plan_id: planId, campaigns, decision, capacity, reason: "proposed" };
}

/** What the plan needs in inboxes and domains, against what exists. Record-only (§9). */
export async function capacityNeeds(storage: Storage, campaigns: PlanCampaign[], now: Date) {
  const cap = loadPlanConfig().capacity;
  const markets = [...new Set(campaigns.map((c) => c.market))].sort();
  return Promise.all(
    markets.map(async (market) => {
      const perDay = campaigns
        .filter((c) => c.market === market)
        .reduce((s, c) => s + c.capacity.sends_per_day, 0);
      const inboxes = (await storage.guardrails.inboxes.list(market)).filter(
        (i) => i.health !== "paused",
      );
      const have = inboxes.reduce((s, i) => s + i.daily_limit, 0);
      const needInboxes = Math.max(0, Math.ceil((perDay - have) / cap.sends_per_inbox_per_day));
      const domains = Math.ceil(needInboxes / cap.inboxes_per_domain);
      const buyBy = new Date(now.getTime()).toISOString().slice(0, 10);
      return {
        market,
        sends_per_day: perDay,
        capacity_now: have,
        inboxes_to_buy: needInboxes,
        domains_to_buy: domains,
        providers_min: cap.min_providers,
        buy_by: buyBy,
        ready_after_weeks: [cap.warmup_weeks_min, cap.warmup_weeks_max] as [number, number],
        monthly_cost_gbp: r2(needInboxes * cap.inbox_cost_gbp_month),
        one_off_cost_gbp: r2(domains * cap.domain_cost_gbp),
        assumed: cap.assumed,
      };
    }),
  );
}

async function openCapacityCard(
  storage: Storage,
  planId: string,
  campaigns: PlanCampaign[],
  o: { now: Date; synthetic: boolean; deadline: string },
) {
  const cap = loadPlanConfig().capacity;
  const needs = await capacityNeeds(storage, campaigns, o.now);
  const short = needs.filter((n) => n.inboxes_to_buy > 0);
  if (!short.length) return null;
  const money = r2(short.reduce((s, n) => s + n.one_off_cost_gbp + n.monthly_cost_gbp, 0));
  return storage.decisions.open({
    type: CAPACITY_TYPE,
    source_ref: `capacity:${planId}`,
    summary:
      short
        .map(
          (n) =>
            `${n.market}: ${n.sends_per_day} sends a day needs ${n.inboxes_to_buy} more inbox${n.inboxes_to_buy === 1 ? "" : "es"} on ${n.domains_to_buy} domain${n.domains_to_buy === 1 ? "" : "s"} (at least ${n.providers_min} providers), warmed up ${n.ready_after_weeks[0]}–${n.ready_after_weeks[1]} weeks`,
        )
        .join("; ") +
      `. About £${money.toFixed(2)} (assumed). Record only: you buy them; nothing is bought here.`,
    money_at_stake_gbp: money,
    // Inbox and domain prices are config placeholders (rule 23): assumed, never "real".
    money_kind: cap.assumed ? "assumed" : "estimated",
    options: [
      {
        key: "noted",
        label: "I'll buy them",
        effect: "Records your plan to buy the inboxes. Nothing is bought or spent by the engine.",
      },
      {
        key: "not_now",
        label: "Not now",
        effect: "Nothing changes. Campaigns send only as fast as the inboxes you have allow.",
      },
    ],
    recommended: "noted",
    safe_default: "not_now",
    deadline: o.deadline,
    context: { plan_id: planId, needs },
    synthetic: o.synthetic,
  });
}

/**
 * plan_generate@1 as a catalogued node: the same function, wrapped as a NodeResult. Deterministic and
 * free; it proposes one plan card and allocates nothing (allocation is Archie's approval, applied by
 * infra/outbound-plan.ts).
 */
export async function planGenerateNode(
  input: { now?: string },
  env: NodeEnv,
): Promise<NodeResult<PlanResult>> {
  const now = input.now ? new Date(input.now) : env.now();
  if (Number.isNaN(now.getTime())) return failed("bad_input", `not a time: ${input.now}`);
  const r = await planGenerate(env.storage, {
    now,
    includeSynthetic: env.synthetic,
    synthetic: env.synthetic,
  });
  return r.plan_id ? done(r) : failed("no_data", r.reason);
}
