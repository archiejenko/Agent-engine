import { loadPortfolioConfig } from "@ae/config";
import type { Storage } from "@ae/storage";

/**
 * A synthetic opportunity for tests, evals and the Phase 3 gate: touches belong to a real opportunity
 * row (foreign keys), which needs a problem, a segment, a route and a channel. Everything is marked
 * synthetic, so nothing here can ever be learned from (rule 10).
 */
export async function seedTestOpportunity(storage: Storage, opportunityId = "opp_test") {
  const port = loadPortfolioConfig();
  await storage.portfolio.routes.sync(port.routes);
  await storage.portfolio.channels.sync(port.channels);
  await storage.portfolio.problems.putMany([
    {
      problem_id: "prb_test_no_modern_website",
      industry_code: "professional_services",
      function: "marketing",
      problem_slug: "no_modern_website",
      statement: "No modern website (synthetic test problem).",
      evidence_fact_ids: [],
      evidence_strength: 0,
      status: "sensed",
      markets_seen: ["UK"],
      seed_hypothesis_ids: [],
      source: "test",
      synthetic: true,
    },
  ]);
  await storage.portfolio.segments.put({
    segment_id: "seg_test_uk",
    market: "UK",
    region: null,
    industry_code: null,
    size_band: null,
    filters: {},
    est_population: null,
    population_source: null,
    as_of: new Date().toISOString(),
    synthetic: true,
  });
  const route = port.routes[0]?.route_id ?? "service_retainer";
  const channel =
    port.channels.find((c) => c.channel_id === "cold_email")?.channel_id ??
    port.channels[0]?.channel_id;
  if (!channel) throw new Error("portfolio config has no channel");
  if (!(await storage.portfolio.opportunities.get(opportunityId, 1)))
    await storage.portfolio.opportunities.add({
      opportunity_id: opportunityId,
      version: 1,
      problem_id: "prb_test_no_modern_website",
      segment_id: "seg_test_uk",
      route_id: route,
      channel_id: channel,
      market: "UK",
      region: null,
      stage: "smoke_test",
      bucket: "explore",
      config: { test: true },
      config_hash: "0123456789abcdef",
      compiled_graph: null,
      lane: "open",
      parent_opportunity_id: null,
      hypothesis_id: null,
      status: "proposed",
      approval_id: null,
      spend_gbp: 0,
      revenue_gbp: 0,
      observed_cac_gbp: null,
      observed_cost_to_serve_gbp: null,
      synthetic: true,
    } as never);
  return { opportunity_id: opportunityId, channel_id: channel };
}
