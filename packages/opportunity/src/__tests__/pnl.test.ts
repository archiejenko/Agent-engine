import {
  classifyCost,
  loadAllocatorConfig,
  loadGraphPolicy,
  loadInfraConfig,
  loadMarketPacksConfig,
  loadModelsConfig,
  rawOpportunity1,
  tagCost,
} from "@ae/config";
import type { OpportunityConfig } from "@ae/contracts";
import { exportNodeLibrary, fixtureLibrary } from "@ae/graph";
import type { CostEventRow, Storage } from "@ae/storage";
import { openSqliteStorage } from "@ae/storage/sqlite";
import { opportunityOfTask } from "@ae/verification";
import { beforeEach, describe, expect, it } from "vitest";
import { compileOpportunity } from "../compile-config.ts";
import { collectMetrics } from "../lifecycle.ts";
import { opportunityPnl, syncOpportunityMoney } from "../pnl.ts";
import { proposeOpportunity } from "../register.ts";
import { recordSale, type SaleInput } from "../sales-link.ts";

/**
 * v4 Phase 5 (1–2): cost kinds on the ledger and per-opportunity P&L, computed in code from the cost and
 * sales ledgers. Every number below is worked out by hand from the fixture.
 */
const NOW = new Date("2027-03-01T12:00:00Z");
const DAY = 86_400_000;
const ago = (d: number) => new Date(NOW.getTime() - d * DAY).toISOString();
let storage: Storage;
let c: OpportunityConfig;
let n = 0;

async function cost(
  amount: number,
  o: Partial<CostEventRow> & { daysAgo: number; opportunity?: string | null },
) {
  const { daysAgo, opportunity, ...rest } = o;
  await storage.costEvents.add(
    tagCost({
      event_id: `ce-${++n}`,
      at: ago(daysAgo),
      run_id: null,
      graph_id: null,
      graph_version: null,
      node_id: null,
      task_id: null,
      opportunity_id: opportunity === undefined ? c.opportunity_id : opportunity,
      revenue_path: "sme_outreach",
      shape_fingerprint: null,
      mode: "live",
      category: "model",
      unit: "model_call",
      quantity: 1,
      unit_price_gbp: amount,
      amount_gbp: amount,
      price_table_version: "t",
      synthetic: false,
      dry_run: false,
      playbook: "sme_outreach",
      step_id: null,
      ...rest,
    }),
  );
}

const sale = (o: Partial<SaleInput> & { reference: string }): SaleInput => ({
  rail: "stripe",
  event: "paid",
  amount_gbp: 199,
  entity_id: "11111111",
  test_mode: false,
  synthetic: false,
  at: ago(1),
  ...o,
});

async function sentTouch(id: string, entity: string) {
  await storage.touches.add({
    touch_id: id,
    opportunity_id: c.opportunity_id,
    version: c.version,
    node_run_id: null,
    business_id: `gb-ch:${entity}`,
    contact_id: null,
    channel_id: "cold_email",
    inbox_id: null,
    market: "UK",
    region: "ENG",
    arm_id: null,
    price_arm: "P1",
    holdout: false,
    basis: "corporate_b2b",
    compliance_pack: "uk@1",
    status: "queued",
    effect_key: null,
    dry_run: false,
    synthetic: false,
  });
  await storage.touches.setStatus(id, "sent", { sent_at: ago(8) });
}

beforeEach(async () => {
  const policy = loadGraphPolicy();
  const live = await exportNodeLibrary({
    tools: [],
    models: loadModelsConfig(),
    playbooks: [],
    policy,
  });
  const r = await compileOpportunity(structuredClone(rawOpportunity1()), {
    library: { ...fixtureLibrary(policy), nodes: live.nodes },
    policy,
    infra: loadInfraConfig(),
    packs: loadMarketPacksConfig(),
    purpose: "dry_run",
  });
  c = r.config as OpportunityConfig;
  storage = await openSqliteStorage(":memory:");
  await proposeOpportunity(storage, r, { synthetic: false });
  n = 0;
});

describe("cost kinds (allocator.json, first matching rule)", () => {
  it("classifies by mode, playbook and node, in that order, with overhead as the default", () => {
    const cfg = loadAllocatorConfig();
    expect(
      classifyCost({ mode: "sandbox", playbook: "sme_outreach", node_id: "send@1" }, cfg),
    ).toBe("build");
    expect(classifyCost({ mode: "planner" }, cfg)).toBe("build");
    expect(classifyCost({ mode: "live", playbook: "claim_site" }, cfg)).toBe("serve");
    expect(classifyCost({ mode: "live", playbook: "graph", node_id: "write_message@1" }, cfg)).toBe(
      "acquisition",
    );
    expect(classifyCost({ mode: "live", node_id: "send@1" }, cfg)).toBe("acquisition");
    expect(classifyCost({ mode: "live", playbook: "post_reply" }, cfg)).toBe("acquisition");
    expect(classifyCost({ mode: "live", playbook: "experiment" }, cfg)).toBe("overhead");
    expect(classifyCost({}, cfg)).toBe("overhead");
  });

  it("a kind the writer set is kept; otherwise it's filled in; and it's stored on the ledger", async () => {
    expect(tagCost({ mode: "live", cost_kind: "serve" }).cost_kind).toBe("serve");
    expect(tagCost({ mode: "live", playbook: "sme_letter" }).cost_kind).toBe("acquisition");
    await cost(0.5, { daysAgo: 1, playbook: "claim_site" });
    const [e] = await storage.costEvents.forOpportunity(c.opportunity_id);
    expect(e?.cost_kind).toBe("serve");
    expect(e?.market).toBe("UK");
  });

  it("a task's opportunity comes from its touch, else its source ref (with or without @version)", () => {
    expect(opportunityOfTask({ source_ref: "opportunity:opp_a@3:touch:ct_1:entity:X" })).toBe(
      "opp_a",
    );
    expect(opportunityOfTask({ source_ref: "opportunity:opp_b:entity:X" })).toBe("opp_b");
    expect(
      opportunityOfTask({
        source_ref: "reply:m1:touch:ct_1:entity:X",
        state: { opportunity_touch: { opportunity_id: "opp_c" } },
      }),
    ).toBe("opp_c");
    expect(opportunityOfTask({ source_ref: "cohort:x:entity:Y" })).toBeNull();
  });
});

describe("per-opportunity P&L", () => {
  async function fixture() {
    // Stages: smoke_test 20–10 days ago, then build_minimum from 10 days ago.
    await storage.portfolio.stages.enter({
      opportunity_id: c.opportunity_id,
      version: c.version,
      stage: "smoke_test",
      entered_at: ago(20),
      cap_gbp: 25,
    });
    await storage.portfolio.stages.exit({
      opportunity_id: c.opportunity_id,
      version: c.version,
      stage: "smoke_test",
      entered_at: ago(20),
      exited_at: ago(10),
      spent_gbp: 0,
      exit_result: "passed",
      evidence: {},
    });
    await storage.portfolio.stages.enter({
      opportunity_id: c.opportunity_id,
      version: c.version,
      stage: "build_minimum",
      entered_at: ago(10),
      cap_gbp: 25,
    });
    // Counted: acquisition 4.00 + 2.00 (smoke_test) + 1.00 (build_minimum); serve 3.00; build 0.50
    // (a node in sandbox mode is build, but sandbox isn't live: excluded); overhead 0.25.
    await cost(4, { daysAgo: 15, node_id: "write_message@1" });
    await cost(2, { daysAgo: 12, category: "tool", node_id: "send@1" });
    await cost(1, { daysAgo: 5, playbook: "post_reply" });
    await cost(3, { daysAgo: 4, playbook: "claim_site" });
    await cost(0.25, { daysAgo: 3, playbook: "experiment" });
    await cost(0.5, { daysAgo: 2, playbook: "graph", cost_kind: "build" });
    // Never counted:
    await cost(100, { daysAgo: 6, synthetic: true }); // synthetic (rule 10)
    await cost(50, { daysAgo: 6, dry_run: true }); // simulated
    await cost(40, { daysAgo: 6, mode: "sandbox" }); // not live
    await cost(30, { daysAgo: -1 }); // after asOf (rule 11)
    await cost(20, { daysAgo: 6, opportunity: "someone_else" });
    await cost(10, { daysAgo: 25 }); // before the first stage: counted, as before_start
    // Revenue: two businesses pay, one test-mode payment and one synthetic one don't count.
    for (const [i, e] of ["11111111", "22222222", "33333333", "44444444"].entries())
      await sentTouch(`ct_${i}`, e);
    await recordSale(
      storage,
      sale({ reference: "s1", entity_id: "11111111", touch_id: "ct_0", amount_gbp: 199 }),
    );
    await recordSale(
      storage,
      sale({ reference: "s2", entity_id: "22222222", touch_id: "ct_1", amount_gbp: 99 }),
    );
    await recordSale(
      storage,
      sale({ reference: "t1", entity_id: "33333333", touch_id: "ct_2", test_mode: true }),
    );
    await recordSale(
      storage,
      sale({ reference: "y1", entity_id: "44444444", touch_id: "ct_3", synthetic: true }),
    );
  }

  it("splits costs by kind and stage, and works out margin, CAC and cost to serve (hand-computed)", async () => {
    await fixture();
    const p = await opportunityPnl(storage, {
      opportunity_id: c.opportunity_id,
      asOf: NOW.toISOString(),
    });
    expect(p.costs).toEqual({ acquisition: 17, serve: 3, build: 0.5, overhead: 0.25 });
    // 4 + 2 + 1 + 10 (before_start, sme_outreach → acquisition) = 17.
    expect(p.total_cost_gbp).toBe(20.75);
    expect(p.revenue_gbp).toBe(298);
    expect(p.paid).toBe(2);
    expect(p.margin_gbp).toBe(277.25);
    expect(p.margin_per_gbp).toBe(13.3614); // 277.25 / 20.75
    expect(p.cac_gbp).toBe(8.5); // 17 / 2
    expect(p.cost_to_serve_gbp_per_month).toBe(1.5); // 3 / 2 paying / 1 month
    expect(p.by_stage).toEqual({
      before_start: { acquisition: 10, serve: 0, build: 0, overhead: 0 },
      smoke_test: { acquisition: 6, serve: 0, build: 0, overhead: 0 },
      build_minimum: { acquisition: 1, serve: 3, build: 0.5, overhead: 0.25 },
    });
    expect(p.events).toBe(7);
    expect(p.synthetic_included).toBe(false);
  });

  it("asOf is point-in-time: only what was recorded before it counts", async () => {
    await fixture();
    const p = await opportunityPnl(storage, {
      opportunity_id: c.opportunity_id,
      asOf: ago(11),
    });
    expect(p.costs).toEqual({ acquisition: 16, serve: 0, build: 0, overhead: 0 });
    expect(p.revenue_gbp).toBe(298); // sales are filtered by the sales ledger's own rules
  });

  it("synthetic rows are added only when asked, and the result says so", async () => {
    await fixture();
    const p = await opportunityPnl(storage, {
      opportunity_id: c.opportunity_id,
      asOf: NOW.toISOString(),
      includeSynthetic: true,
    });
    expect(p.costs.acquisition).toBe(117);
    expect(p.synthetic_included).toBe(true);
  });

  it("writes the opportunity's money columns from real money, and the lifecycle's spend is the ledger's", async () => {
    await fixture();
    await syncOpportunityMoney(storage, {
      opportunity_id: c.opportunity_id,
      version: c.version,
      now: NOW,
    });
    const row = await storage.portfolio.opportunities.get(c.opportunity_id, c.version);
    expect(row).toMatchObject({
      spend_gbp: 20.75,
      revenue_gbp: 298,
      observed_cac_gbp: 8.5,
      observed_cost_to_serve_gbp: 1.5,
    });
    const { metrics } = await collectMetrics(storage, {
      opportunity_id: c.opportunity_id,
      version: c.version,
      stage: "build_minimum",
      cap_gbp: 25,
      now: NOW,
    });
    expect(metrics.spent_gbp).toBe(20.75);
    expect(metrics.cost_to_serve_gbp_per_month).toBe(1.5);
  });
});
