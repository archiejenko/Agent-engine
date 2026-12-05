import { loadInfraConfig, loadPortfolioConfig } from "@ae/config";
import { allocateForTest } from "@ae/infra";
import type { CellMember, Storage } from "@ae/storage";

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

/**
 * Puts test businesses into the test opportunity the way production does (a real `outbound_plan`
 * decision, decided on the one recorded-approval path): since outbound Phase 3 nothing is sent to a
 * business outside an approved campaign allocation (PLAN-outbound.md §7).
 */
export async function allocateTestBusinesses(
  storage: Storage,
  businesses: string[],
  o: { opportunityId?: string; version?: number; state?: "approved" | "queued" | "enriched" } = {},
) {
  return allocateForTest(storage, loadInfraConfig(), businesses, {
    target: { opportunity_id: o.opportunityId ?? "opp_test", version: o.version ?? 1 },
    campaign: `t_${(o.opportunityId ?? "opp_test").replace(/[^a-z0-9_]/gi, "").toLowerCase()}_${crypto.randomUUID().slice(0, 6)}`,
    ...(o.state ? { state: o.state } : {}),
  });
}

/** One Market Map cell for plan fixtures (plan_generate eval, plan UI test): counts of each kind of member. */
export interface PlanCellFixture {
  cell_id: string;
  market: "UK" | "US";
  region_code: string;
  region_name: string;
  rows: number;
  fit: number;
  members: Partial<
    Record<"eligible" | "free_mail" | "unmatched_sole_trader" | "has_website", number>
  >;
}

/**
 * Seeds mapped cells with members for plan_generate (TESTS, GATES AND EVALS ONLY). Eligible members are
 * company-email, no-website, registry-matched businesses; the rest are kinds the plan must never pick.
 */
export async function seedPlanCells(storage: Storage, cells: PlanCellFixture[]): Promise<Storage> {
  await storage.cells.define(
    cells.map((c) => ({
      cell_id: c.cell_id,
      market: c.market,
      region_code: c.region_code,
      region_name: c.region_name,
      maps_category: "Plumber",
      sic_codes: ["43220"],
      naics_codes: ["238220"],
    })),
  );
  let n = 0;
  const members: CellMember[] = [];
  for (const c of cells) {
    const add = (kind: string, m: Partial<CellMember>) => {
      for (let i = 0; i < (c.members[kind as keyof PlanCellFixture["members"]] ?? 0); i++) {
        n++;
        members.push({
          cell_id: c.cell_id,
          business_id:
            kind === "unmatched_sole_trader"
              ? `bz:${String(n).padStart(32, "0")}`
              : c.market === "US"
                ? `us-fl:${String(n).padStart(8, "0")}`
                : `gb-ch:${String(n).padStart(8, "0")}`,
          market: c.market,
          placed_by: "lad:eval",
          registry_match: true,
          recipient_type: "corporate",
          rating: 4.6,
          review_count: 40,
          has_website: false,
          domain: null,
          has_email: true,
          free_mail: false,
          claimed: null,
          business_status: "OPERATIONAL",
          first_run_id: "r1",
          last_run_id: "r1",
          first_seen_at: "2026-12-05T10:00:00.000Z",
          last_seen_at: "2026-12-05T10:00:00.000Z",
          synthetic: false,
          ...m,
        });
      }
    };
    add("eligible", {});
    add("free_mail", { free_mail: true });
    add("unmatched_sole_trader", { registry_match: false, recipient_type: "sole_trader" });
    add("has_website", { has_website: true, domain: "example.co.uk" });
  }
  await storage.vault.businesses.putMany(
    members.map((m) => ({
      business_id: m.business_id,
      name: `Business ${m.business_id}`,
      name_normalised: `BUSINESS ${m.business_id}`,
      market: m.market,
      region: null,
      status: null,
      company_type: null,
      industry_code: null,
      size_band: null,
      primary_domain: m.domain,
      merged_into: null,
      source_run_id: "r1",
    })) as never,
  );
  await storage.cellMembers.upsertMany(members);
  for (const c of cells)
    await storage.cells.applyMeasurement({
      cell_id: c.cell_id,
      treg_rows: c.rows,
      treg_with_email: c.rows,
      densities: { no_website: { share: 0.8, n: c.rows } },
      ch_match_rate: 0.9,
      corporate_share: 0.9,
      free_mail_share: 0.1,
      sole_trader_share: 0.1,
      offer_fit: { web_build: c.fit },
      mapped_at: "2026-12-05T10:00:00Z",
      run_cost_gbp: 0.02,
      source_ids: ["treg_local_business"],
      run_id: "r1",
      synthetic: false,
    });
  return storage;
}
