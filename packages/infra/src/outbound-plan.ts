import { loadPlanConfig, loadPortfolioConfig } from "@ae/config";
import { type CampaignAllocation, type PlanCampaign, PlanEdits } from "@ae/contracts";
import type { DecisionRow, Storage } from "@ae/storage";

/**
 * Outbound Phase 3 (PLAN-outbound.md §7, §9): what Archie's answer to an `outbound_plan` card does. This
 * is the ONLY writer of `campaign_allocations` (an architecture test enforces it): an allocation exists
 * only because Archie approved its campaign through /api/decisions/:id/decide, and it carries that
 * owner approval's id.
 *
 * - approve: every campaign not left out (`payload.exclude`) becomes a portfolio opportunity
 *   `opp_<campaign>` (route service_retainer, channel cold_email), approved with this approval, and its
 *   businesses are allocated in state `approved` (enrich/verify/report/contacts only; queueing for send
 *   is a later step). An edit (`payload.edited_text`, JSON {campaigns: {id: {allocation?, drop_cells?}}})
 *   may only narrow a campaign and makes it version 2. Left-out campaigns count as rejected.
 * - reject: nothing is allocated; each cell × offer is recorded in `cell_rejections` so it isn't
 *   proposed again for 30 days unless its data hash changes.
 * - defaulted (no answer by the deadline): nothing is allocated, and it is NOT recorded as Archie's
 *   rejection (rule 19), so the cells may come back in the next plan.
 */

export const PLAN_TYPE = "outbound_plan";

type Payload = { edited_text?: string | null; exclude?: string[]; reason?: string | null };

/** Applies an edit; refuses anything that would widen the campaign. */
export function applyCampaignEdit(c: PlanCampaign, edits: PlanEdits | null): PlanCampaign {
  const e = edits?.campaigns[c.campaign_id];
  if (!e) return c;
  const changes: string[] = [];
  const drop = new Set(e.drop_cells ?? []);
  for (const id of drop)
    if (!c.cells.some((x) => x.cell_id === id))
      throw new Error(`edit drops ${id}, which isn't in ${c.campaign_id}`);
  let cells = c.cells.filter((x) => !drop.has(x.cell_id));
  if (drop.size) changes.push(`dropped ${[...drop].join(", ")}`);
  if (c.cells.length && !cells.length)
    throw new Error(`edit leaves ${c.campaign_id} with no cells; leave it out`);
  // Businesses keep their proposed order (cell rank order), so a smaller allocation is a prefix.
  const kept = new Set(cells.map((x) => x.cell_id));
  const byCell = new Map<string, string[]>();
  let k = 0;
  for (const x of c.cells) {
    byCell.set(x.cell_id, c.business_ids.slice(k, k + x.allocated));
    k += x.allocated;
  }
  // A signal campaign has no cells: its businesses are the list itself.
  let ids = c.cells.length
    ? c.cells.filter((x) => kept.has(x.cell_id)).flatMap((x) => byCell.get(x.cell_id) ?? [])
    : [...c.business_ids];
  if (e.allocation !== undefined) {
    if (e.allocation > ids.length)
      throw new Error(
        `edit asks for ${e.allocation} businesses in ${c.campaign_id}; at most ${ids.length} were proposed`,
      );
    if (e.allocation < ids.length) changes.push(`allocation ${ids.length} → ${e.allocation}`);
    ids = ids.slice(0, e.allocation);
  }
  if (!changes.length) return c;
  const left = new Set(ids);
  cells = cells
    .map((x) => ({
      ...x,
      allocated: (byCell.get(x.cell_id) ?? []).filter((id) => left.has(id)).length,
    }))
    .filter((x) => x.allocated > 0);
  const scale = c.allocation ? ids.length / c.allocation : 0;
  const s = (n: number) => Math.round(n * scale * 100) / 100;
  return {
    ...c,
    version: c.version + 1,
    cells,
    business_ids: ids,
    allocation: ids.length,
    cost: {
      per_lead_gbp: c.cost.per_lead_gbp,
      enrichment_gbp: s(c.cost.enrichment_gbp),
      send_gbp: s(c.cost.send_gbp),
      total_gbp: s(c.cost.total_gbp),
    },
    expected: {
      ...c.expected,
      replies: {
        low: s(c.expected.replies.low),
        mid: s(c.expected.replies.mid),
        high: s(c.expected.replies.high),
      },
      sales: { low: 0, mid: s(c.expected.sales.mid), high: s(c.expected.sales.high) },
      margin_gbp: s(c.expected.margin_gbp),
    },
    edited: { from_version: c.version, changes },
  };
}

const opportunityIdFor = (c: PlanCampaign) => c.target?.opportunity_id ?? `opp_${c.campaign_id}`;
const LIVE = new Set(["approved", "running", "scaled"]);

/**
 * The opportunity a campaign targets must already be signed (approved/running). The one exception is a
 * synthetic proposed row (tests and the simulator, rule 10), which this approval approves: a real
 * opportunity is only ever signed through its own contract card.
 */
async function joinTarget(
  storage: Storage,
  c: PlanCampaign,
  approvalId: string,
): Promise<{ id: string; version: number }> {
  const t = c.target as { opportunity_id: string; version: number };
  const opp = await storage.portfolio.opportunities.get(t.opportunity_id, t.version);
  if (!opp)
    throw new Error(
      `campaign ${c.campaign_id} targets ${t.opportunity_id} v${t.version}, which doesn't exist`,
    );
  if (!LIVE.has(opp.status)) {
    if (opp.status !== "proposed" || !opp.synthetic)
      throw new Error(
        `campaign ${c.campaign_id} targets ${t.opportunity_id} v${t.version}, which isn't signed`,
      );
    await storage.portfolio.opportunities.approve(t.opportunity_id, t.version, approvalId);
  }
  return { id: t.opportunity_id, version: t.version };
}

async function createCampaign(
  storage: Storage,
  c: PlanCampaign,
  o: { planId: string; approvalId: string; at: string; synthetic: boolean },
): Promise<number> {
  const target = c.target ? await joinTarget(storage, c, o.approvalId) : null;
  const oppId = opportunityIdFor(c);
  const version = target?.version ?? c.version;
  if (!target) await newCampaignOpportunity(storage, c, o);
  const cellOf = new Map<string, string>();
  let k = 0;
  for (const x of c.cells) {
    for (const id of c.business_ids.slice(k, k + x.allocated)) cellOf.set(id, x.cell_id);
    k += x.allocated;
  }
  // A business already allocated elsewhere since the plan was made is skipped, never double-allocated.
  const taken = await storage.campaignAllocations.taken();
  const rows: CampaignAllocation[] = c.business_ids
    .filter((id) => !taken.has(id))
    .map((business_id) => ({
      opportunity_id: oppId,
      version,
      business_id,
      cell_id: cellOf.get(business_id) ?? null,
      origin: c.origin,
      state: "approved",
      approval_id: o.approvalId,
      plan_id: o.planId,
      approved_at: o.at,
      updated_at: o.at,
      synthetic: o.synthetic,
    }));
  return storage.campaignAllocations.createApproved(rows, {
    actor: "archie",
    reason: `plan ${o.planId} approved`,
    at: o.at,
  });
}

/** A new campaign: its problem, segment and portfolio opportunity, approved with Archie's approval. */
async function newCampaignOpportunity(
  storage: Storage,
  c: PlanCampaign,
  o: { planId: string; approvalId: string; at: string; synthetic: boolean },
): Promise<void> {
  const oppId = opportunityIdFor(c);
  const port = loadPortfolioConfig();
  await storage.portfolio.routes.sync(port.routes);
  await storage.portfolio.channels.sync(port.channels);
  const problemId = `prb_outbound_${c.offer_id}`;
  await storage.portfolio.problems.putMany([
    {
      problem_id: problemId,
      industry_code: "professional_services",
      function: "marketing",
      problem_slug: `outbound_${c.offer_id}`,
      statement: `Local businesses that fit the ${c.offer_id} offer (outbound plan).`,
      evidence_fact_ids: [],
      evidence_strength: 0,
      status: "sensed",
      markets_seen: [c.market],
      seed_hypothesis_ids: [],
      source: "outbound_plan",
      synthetic: o.synthetic,
    },
  ] as never);
  const segmentId = `seg_${c.campaign_id}`;
  await storage.portfolio.segments.put({
    segment_id: segmentId,
    market: c.market,
    region: null,
    industry_code: null,
    size_band: null,
    filters: { cells: c.cells.map((x) => x.cell_id), origin: c.origin },
    est_population: c.cells.reduce((s, x) => s + x.eligible, 0),
    population_source: "market_map",
    as_of: o.at,
    synthetic: o.synthetic,
  } as never);
  if (!(await storage.portfolio.opportunities.get(oppId, c.version)))
    await storage.portfolio.opportunities.add({
      opportunity_id: oppId,
      version: c.version,
      problem_id: problemId,
      segment_id: segmentId,
      route_id: "service_retainer",
      channel_id: "cold_email",
      market: c.market,
      region: null,
      stage: "smoke_test",
      bucket: "explore",
      config: { kind: "outbound_campaign", plan_id: o.planId, campaign: c },
      config_hash: await hash(c),
      compiled_graph: null,
      lane: "paid_own_use",
      parent_opportunity_id: null,
      hypothesis_id: null,
      status: "proposed",
      approval_id: null,
      spend_gbp: 0,
      revenue_gbp: 0,
      observed_cac_gbp: null,
      observed_cost_to_serve_gbp: null,
      synthetic: o.synthetic,
    } as never);
  await storage.portfolio.opportunities.approve(oppId, c.version, o.approvalId);
}

const hash = async (v: unknown) =>
  [
    ...new Uint8Array(
      await crypto.subtle.digest("SHA-256", new TextEncoder().encode(JSON.stringify(v))),
    ),
  ]
    .map((x) => x.toString(16).padStart(2, "0"))
    .join("");

async function recordRejections(
  storage: Storage,
  planId: string,
  campaigns: PlanCampaign[],
  at: string,
  synthetic: boolean,
) {
  for (const c of campaigns)
    for (const x of c.cells)
      await storage.rejections.add({
        cell_id: x.cell_id,
        offer_id: c.offer_id,
        rejected_at: at,
        data_hash: x.data_hash,
        plan_id: planId,
        synthetic,
      });
}

/** Live origin × cell × campaign arms once these campaigns are added (the allocator's arms-cap check). */
export async function armsAfter(storage: Storage, add: PlanCampaign[]): Promise<number> {
  const key = (origin: string, cell: string | null, opp: string) => `${origin}|${cell}|${opp}`;
  const live = new Set(
    (await storage.campaignAllocations.liveArms()).map((a) =>
      key(a.origin, a.cell_id, a.opportunity_id),
    ),
  );
  for (const c of add) {
    const opp = c.target?.opportunity_id ?? opportunityIdFor(c);
    const cells = c.cells.length ? c.cells.map((x) => x.cell_id) : [null];
    for (const cell of cells) live.add(key(c.origin, cell, opp));
  }
  return live.size;
}

export async function applyPlanAnswer(
  storage: Storage,
  x: DecisionRow,
  option: string,
  o: { approvalId: string | null; defaulted: boolean; payload: Payload; now: Date },
): Promise<{ allocated: number; approved: string[]; rejected: string[] }> {
  const planId = x.source_ref.slice("plan:".length);
  const plan = await storage.plans.get(planId);
  if (!plan) throw new Error(`no plan ${planId}`);
  const at = o.now.toISOString();
  const campaigns = plan.campaigns as PlanCampaign[];
  if (o.defaulted || option !== "approve" || !o.approvalId) {
    // A default is not Archie's rejection (rule 19): nothing recorded against the cells.
    if (!o.defaulted && option === "reject")
      await recordRejections(storage, planId, campaigns, at, plan.synthetic);
    await storage.plans.setStatus(planId, o.defaulted ? "defaulted" : "decided", at);
    return { allocated: 0, approved: [], rejected: campaigns.map((c) => c.campaign_id) };
  }
  const exclude = new Set(o.payload.exclude ?? []);
  for (const id of exclude)
    if (!campaigns.some((c) => c.campaign_id === id))
      throw new Error(`can't leave out ${id}: it isn't in plan ${planId}`);
  const edits = o.payload.edited_text ? PlanEdits.parse(JSON.parse(o.payload.edited_text)) : null;
  for (const id of Object.keys(edits?.campaigns ?? {}))
    if (!campaigns.some((c) => c.campaign_id === id))
      throw new Error(`can't edit ${id}: it isn't in plan ${planId}`);
  // Validate every edit before writing anything (fail closed, nothing half-applied).
  const kept = campaigns
    .filter((c) => !exclude.has(c.campaign_id))
    .map((c) => applyCampaignEdit(c, edits));
  const left = campaigns.filter((c) => exclude.has(c.campaign_id));
  // The arms cap (PLAN-outbound.md §8), checked again where allocations are made: live arms plus this
  // plan's must stay within it, or nothing is allocated (fail closed).
  const arms = await armsAfter(storage, kept);
  const cap = loadPlanConfig().arms_cap;
  if (arms > cap)
    throw new Error(`arms cap: approving this would make ${arms} live arms (at most ${cap})`);
  let allocated = 0;
  for (const c of kept)
    allocated += await createCampaign(storage, c, {
      planId,
      approvalId: o.approvalId,
      at,
      synthetic: plan.synthetic,
    });
  await recordRejections(storage, planId, left, at, plan.synthetic);
  await storage.plans.setCampaigns(
    planId,
    campaigns.map((c) => kept.find((k) => k.campaign_id === c.campaign_id) ?? c),
  );
  await storage.plans.setStatus(planId, "decided", at);
  return {
    allocated,
    approved: kept.map((c) => c.campaign_id),
    rejected: left.map((c) => c.campaign_id),
  };
}

/**
 * Outbound Phase 7: Archie's answer on a batched held-items card (`outbound_held`, source_ref
 * "held:<opportunity id>:<day>"). "release" moves the businesses listed on the card, if they are still
 * held, to `released` (they can be planned again later). "keep", or a default, changes nothing (rule 19).
 * Nothing is spent or sent either way.
 */
export async function applyHeldAnswer(
  storage: Storage,
  x: DecisionRow,
  option: string,
  o: { approvalId: string | null; defaulted: boolean; now: Date },
): Promise<{ released: number }> {
  if (o.defaulted || option !== "release" || !o.approvalId) return { released: 0 };
  const c = x.context as { opportunity_id: string; business_ids: string[] };
  const listed = new Set(c.business_ids);
  let released = 0;
  for (const a of await storage.campaignAllocations.forOpportunity(c.opportunity_id)) {
    if (!listed.has(a.business_id) || a.state !== "held") continue;
    await storage.campaignAllocations.setState(a.opportunity_id, a.business_id, "released", {
      reason: `released by Archie (held card ${x.id})`,
      actor: `decision:${x.id}`,
      at: o.now.toISOString(),
    });
    released++;
  }
  return { released };
}
