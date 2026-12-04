import {
  loadDecisionsConfig,
  loadGraphPolicy,
  loadInfraConfig,
  loadMarketPacksConfig,
  loadModelsConfig,
  rawOpportunity1,
} from "@ae/config";
import { exportNodeLibrary, fixtureLibrary } from "@ae/graph";
import { compileOpportunity, proposeOpportunity, recordSale } from "@ae/opportunity";
import type { Storage } from "@ae/storage";
import { openSqliteStorage } from "@ae/storage/sqlite";
import { beforeEach, describe, expect, it } from "vitest";
import { ALLOCATION_CURRENT, weeklyAllocation, weekOf } from "../allocation.ts";
import { type DecisionDeps, decide, expireDecisions } from "../decisions.ts";

/**
 * v4 Phase 5: the weekly portfolio allocator as a job. Advisory until three real opportunities each have
 * a real sale: one "Weekly budget split" card whose safe default keeps last week's split (rule 19).
 * Synthetic opportunities never get or shape a real budget (rule 10).
 */
let storage: Storage;
let d: DecisionDeps;
const MONDAY = new Date("2027-03-01T09:00:00.000Z");

async function add(id: string, o: { synthetic?: boolean; running?: boolean } = {}) {
  const policy = loadGraphPolicy();
  const live = await exportNodeLibrary({
    tools: [],
    models: loadModelsConfig(),
    playbooks: [],
    policy,
  });
  const raw = structuredClone(rawOpportunity1()) as Record<string, unknown> & {
    arms: { price: unknown[] };
    route: { offer: { setup_gbp: number | null } };
  };
  raw.opportunity_id = id;
  raw.arms.price = [
    { arm: "P1", monthly_gbp: 49, assumed: false },
    { arm: "P2", monthly_gbp: 99, assumed: false },
  ];
  raw.route.offer.setup_gbp = 150;
  const r = await compileOpportunity(raw, {
    library: { ...fixtureLibrary(policy), nodes: live.nodes },
    policy,
    infra: loadInfraConfig(),
    packs: loadMarketPacksConfig(),
    purpose: "dry_run",
  });
  await proposeOpportunity(storage, r, { synthetic: o.synthetic ?? false });
  if (o.running !== false) await storage.portfolio.opportunities.setStatus(id, 1, "running");
}

let n = 0;
async function sale(opportunity: string) {
  const id = `ct_${++n}`;
  const entity = String(n).padStart(8, "0");
  await storage.touches.add({
    touch_id: id,
    opportunity_id: opportunity,
    version: 1,
    node_run_id: null,
    business_id: `gb-ch:${entity}`,
    contact_id: null,
    channel_id: "cold_email",
    inbox_id: null,
    market: "UK",
    region: "ENG",
    arm_id: "website_age_years×claim_this_site",
    price_arm: "P1",
    holdout: false,
    basis: "corporate_b2b",
    compliance_pack: "uk@1",
    status: "queued",
    effect_key: null,
    dry_run: false,
    synthetic: false,
  });
  await storage.touches.setStatus(id, "sent", {
    sent_at: new Date(MONDAY.getTime() - 5 * 86_400_000).toISOString(),
  });
  await recordSale(storage, {
    rail: "stripe",
    reference: `s_${id}`,
    event: "paid",
    amount_gbp: 199,
    entity_id: entity,
    touch_id: id,
    test_mode: false,
    synthetic: false,
    at: new Date(MONDAY.getTime() - 86_400_000).toISOString(),
  });
}

beforeEach(async () => {
  storage = await openSqliteStorage(":memory:");
  d = {
    storage,
    cfg: loadInfraConfig(),
    dcfg: loadDecisionsConfig(),
    now: () => MONDAY,
  };
  await storage.poolEvents.add({
    event_id: "top",
    at: "2027-01-01T00:00:00.000Z",
    kind: "topup",
    amount_gbp: 500,
    approval_id: "a",
    by: "archie",
    note: null,
  });
  n = 0;
});

const job = (now = MONDAY) => weeklyAllocation(storage, { cfg: d.cfg, dcfg: d.dcfg, now });

describe("the weekly split", () => {
  it("weeks start on Monday (UTC)", () => {
    expect(weekOf(new Date("2027-03-07T23:00:00Z"))).toBe("2027-03-01"); // a Sunday
    expect(weekOf(MONDAY)).toBe("2027-03-01");
  });

  it("advisory: one card a week, safe default 'keep last week's split', nothing set until Archie applies", async () => {
    await add("opp_alpha");
    await add("opp_beta");
    const r = await job();
    expect(r?.run.mode).toBe("advisory");
    expect(r?.card).toMatchObject({
      type: "budget_split",
      safe_default: "keep_last_week",
      recommended: "apply",
    });
    expect(r?.split.rows.map((x) => x.opportunity_id).sort()).toEqual(["opp_alpha", "opp_beta"]);
    expect(await storage.controls.get(ALLOCATION_CURRENT)).toBeNull();
    expect(await job(new Date(MONDAY.getTime() + 2 * 86_400_000))).toBeNull(); // once a week
    await decide(d, r?.card?.id as string, "apply", "archie");
    expect(await storage.controls.get(ALLOCATION_CURRENT)).toMatchObject({
      week: "2027-03-01",
      run_id: r?.run.run_id,
    });
  });

  it("a card that defaults keeps last week's split and is recorded as defaulted (rule 19)", async () => {
    await add("opp_alpha");
    const r = await job();
    await expireDecisions({ ...d, now: () => new Date(MONDAY.getTime() + 10 * 86_400_000) });
    const card = await storage.decisions.get(r?.card?.id as string);
    expect(card?.status).toBe("defaulted");
    expect(await storage.controls.get(ALLOCATION_CURRENT)).toBeNull();
  });

  it("the week's total is capped by the agent pool (runway) and seven days of the global cap", async () => {
    await add("opp_alpha");
    await storage.poolEvents.add({
      event_id: "down",
      at: "2027-01-02T00:00:00.000Z",
      kind: "adjustment",
      amount_gbp: -488,
      approval_id: "a",
      by: "archie",
      note: null,
    });
    const r = await job();
    expect(r?.run.total_gbp).toBe(12);
  });

  it("synthetic and non-running opportunities never get a real budget (rule 10)", async () => {
    await add("opp_real");
    await add("opp_fake", { synthetic: true });
    await add("opp_waiting", { running: false });
    const r = await job();
    expect(r?.split.rows.map((x) => x.opportunity_id)).toEqual(["opp_real"]);
  });

  it("advice only until two real opportunities have real revenue; then applied directly (no card)", async () => {
    // One opportunity with revenue (and one without): still a card; the split is moot with one earner.
    await add("opp_a");
    await sale("opp_a");
    await add("opp_b");
    const first = await job();
    expect(first?.run.mode).toBe("advisory");
    expect(first?.card).not.toBeNull();
    // A second opportunity with real revenue: applied directly, no card.
    await sale("opp_b");
    const r = await job(new Date(MONDAY.getTime() + 7 * 86_400_000));
    expect(r?.run.mode).toBe("applied");
    expect(r?.card).toBeNull();
    expect(await storage.controls.get(ALLOCATION_CURRENT)).toMatchObject({ run_id: r?.run.run_id });
    // Both are exploit (paid, positive margin).
    expect(r?.split.rows.every((x) => x.bucket === "exploit")).toBe(true);
  });
});
