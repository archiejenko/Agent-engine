import { loadPortfolioConfig } from "@ae/config";
import type { OpportunityConfig } from "@ae/contracts";
import type { Storage } from "@ae/storage";
import type { OpportunityCompileResult } from "./compile-config.ts";

/**
 * v4 Phase 4: a compiled opportunity config becomes a PROPOSED portfolio row (with its problem, segment,
 * route and channel), waiting for Archie's signature. Nothing runs until the signing card's apply()
 * approves it (`opportunities.approve`) and the lifecycle starts.
 *
 * Idempotent: the same config version is added once. A changed config is a new version (a new contract),
 * never an edit of the old row.
 */
export async function proposeOpportunity(
  storage: Storage,
  r: OpportunityCompileResult,
  o: { synthetic?: boolean; now?: Date } = {},
): Promise<{ opportunity_id: string; version: number; added: boolean }> {
  if (!r.ok || !r.config || !r.config_hash || !r.compiled)
    throw new Error("only a config that compiled can be proposed");
  const c: OpportunityConfig = r.config;
  const at = (o.now ?? new Date()).toISOString();
  const synthetic = o.synthetic ?? false;
  if (await storage.portfolio.opportunities.get(c.opportunity_id, c.version))
    return { opportunity_id: c.opportunity_id, version: c.version, added: false };
  const port = loadPortfolioConfig();
  await storage.portfolio.routes.sync(port.routes);
  await storage.portfolio.channels.sync(port.channels);
  await storage.portfolio.problems.putMany([
    {
      problem_id: c.problem.problem_id,
      industry_code: "professional_services",
      function: "marketing",
      problem_slug: c.problem.problem_id.replace(/^prb_/, ""),
      statement: `Problem for ${c.opportunity_id} (from its signed config).`,
      evidence_fact_ids: c.problem.evidence_fact_ids,
      evidence_strength: 0,
      status: "sensed",
      markets_seen: [c.segment.market],
      seed_hypothesis_ids: [],
      source: "opportunity_config",
      synthetic,
    },
  ] as never);
  await storage.portfolio.segments.put({
    segment_id: c.segment.segment_id,
    market: c.segment.market,
    region: c.segment.region,
    industry_code: null,
    size_band: `${c.segment.filters.staff_min}-${c.segment.filters.staff_max}`,
    filters: c.segment.filters,
    est_population: null,
    population_source: null,
    as_of: at,
    synthetic,
  } as never);
  await storage.portfolio.opportunities.add({
    opportunity_id: c.opportunity_id,
    version: c.version,
    problem_id: c.problem.problem_id,
    segment_id: c.segment.segment_id,
    route_id: c.route.route_id,
    channel_id: c.channel.channel_id,
    market: c.segment.market,
    region: c.segment.region,
    stage: "hypothesise",
    bucket: "exploit",
    config: c as unknown as Record<string, unknown>,
    config_hash: r.config_hash,
    compiled_graph: JSON.stringify(r.compiled),
    lane: c.lane,
    parent_opportunity_id: null,
    hypothesis_id: null,
    status: "proposed",
    approval_id: null,
    spend_gbp: 0,
    revenue_gbp: 0,
    observed_cac_gbp: null,
    observed_cost_to_serve_gbp: null,
    synthetic,
  } as never);
  return { opportunity_id: c.opportunity_id, version: c.version, added: true };
}
