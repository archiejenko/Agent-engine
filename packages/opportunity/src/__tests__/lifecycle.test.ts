import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import {
  loadGraphPolicy,
  loadInfraConfig,
  loadLifecycleConfig,
  loadMarketPacksConfig,
  loadModelsConfig,
  rawOpportunity1,
} from "@ae/config";
import type { OpportunityConfig } from "@ae/contracts";
import { exportNodeLibrary, fixtureLibrary } from "@ae/graph";
import type { Storage } from "@ae/storage";
import { openSqliteStorage } from "@ae/storage/sqlite";
import { beforeEach, describe, expect, it } from "vitest";
import { compileOpportunity, type OpportunityCompileResult } from "../compile-config.ts";
import {
  type DiagnosisInputs,
  decide,
  diagnoseFailure,
  lifecycleTick,
  startLifecycle,
} from "../lifecycle.ts";
import type { Metrics } from "../metrics.ts";
import { proposeOpportunity } from "../register.ts";

/** v4 Phase 4 gate check 2: the lifecycle state machine (PLAN.md §5.4). */
const t = loadLifecycleConfig();
let compiled: OpportunityCompileResult;
let c: OpportunityConfig;

async function compileWith(mutate: (x: Record<string, any>) => void = () => {}) {
  const policy = loadGraphPolicy();
  const live = await exportNodeLibrary({
    tools: [],
    models: loadModelsConfig(),
    playbooks: [],
    policy,
  });
  const raw = structuredClone(rawOpportunity1()) as Record<string, any>;
  mutate(raw);
  return compileOpportunity(raw, {
    library: { ...fixtureLibrary(policy), nodes: live.nodes },
    policy,
    infra: loadInfraConfig(),
    packs: loadMarketPacksConfig(),
    purpose: "dry_run",
  });
}

const base = (o: Partial<Metrics> = {}): Metrics => ({
  sends: 0,
  replies: 0,
  positive_replies: 0,
  opt_outs: 0,
  complaints: 0,
  bounces: 0,
  paid: 0,
  reply_rate: 0,
  positive_rate: 0,
  opt_out_rate: 0,
  complaint_rate: 0,
  spent_gbp: 0,
  revenue_gbp: 0,
  margin_per_gbp: 0,
  cac_gbp: 0,
  first_year_value_gbp: 0,
  cost_to_serve_gbp_per_month: 0,
  days_since_start: 0,
  days_in_stage: 0,
  "stage.spent_gbp": 0,
  "stage.cap_gbp": 25,
  "stage.passed": false,
  "stage.days": 0,
  "breaker.tripped_count_7d": 0,
  ...o,
});
const diag = (o: Partial<DiagnosisInputs> = {}): DiagnosisInputs => ({
  problem_evidence: 0.5,
  deliverability_ok: true,
  not_now_or_price_share: 0,
  already_extended: false,
  ...o,
});

beforeEach(async () => {
  compiled = await compileWith();
  c = compiled.config as OpportunityConfig;
});

describe("decide (pure)", () => {
  it("passes the smoke test on its exit rule; the next stage starts", () => {
    const tr = decide({
      config: c,
      stage: "smoke_test",
      metrics: base({ sends: 40, positive_replies: 2 }),
      diagnosis: diag(),
      blocked: {},
    });
    expect(tr).toMatchObject({ kind: "advance", from: "smoke_test", to: "build_minimum" });
  });
  it("kill rules come first, and the diagnosis table runs before any kill", () => {
    const tr = decide({
      config: c,
      stage: "smoke_test",
      // Two positives would pass, but two breaker trips in 7 days kill it.
      metrics: base({ sends: 60, positive_replies: 2, "breaker.tripped_count_7d": 2 }),
      diagnosis: diag(),
      blocked: {},
    });
    expect(tr.kind).toBe("end");
    if (tr.kind !== "end") return;
    expect(tr.result).toBe("breaker");
    expect(tr.diagnosis.class).toBeDefined();
  });
  it("a failed stage with too little data is extended once (≤ 50% more cap), then killed", () => {
    const m = base({ sends: 10, "stage.days": 21 });
    const first = decide({
      config: c,
      stage: "smoke_test",
      metrics: m,
      diagnosis: diag(),
      blocked: {},
    });
    expect(first).toMatchObject({ kind: "extend", extra_cap_gbp: 12.5 });
    const second = decide({
      config: c,
      stage: "smoke_test",
      metrics: m,
      diagnosis: diag({ already_extended: true }),
      blocked: {},
    });
    expect(second).toMatchObject({ kind: "end", result: "failed" });
  });
  it("advancing into distribute is blocked while prices aren't set", () => {
    const tr = decide({
      config: c,
      stage: "build_minimum",
      metrics: base({ "stage.days": 14 }),
      diagnosis: diag(),
      blocked: compiled.blocked_stages,
    });
    expect(tr).toMatchObject({ kind: "blocked", to: "distribute" });
  });
  it("serve scales on success.scale_when", () => {
    const tr = decide({
      config: c,
      stage: "serve",
      metrics: base({ paid: 3, margin_per_gbp: 2 }),
      diagnosis: diag(),
      blocked: {},
    });
    expect(tr).toMatchObject({ kind: "advance", to: "scale" });
  });
  it("a rule over a metric that's missing fails closed (stays, reports the error)", () => {
    const m = base();
    delete (m as Record<string, unknown>)["stage.spent_gbp"];
    const tr = decide({
      config: c,
      stage: "smoke_test",
      metrics: m,
      diagnosis: diag(),
      blocked: {},
    });
    expect(tr).toMatchObject({ kind: "error" });
  });
});

describe("diagnose_failure: the §5.4 table, in order", () => {
  it("classifies each synthetic funnel to its known cause", () => {
    const cases: [Partial<Metrics>, Partial<DiagnosisInputs>, string][] = [
      [{ sends: 20 }, {}, "insufficient_data"],
      [{ sends: 100, reply_rate: 0.005 }, { problem_evidence: 0.8 }, "wrong_channel"],
      // Strong evidence but deliverability isn't OK: not "wrong channel".
      [
        { sends: 100, reply_rate: 0.005 },
        { problem_evidence: 0.8, deliverability_ok: false },
        "no_demand",
      ],
      [{ sends: 100, reply_rate: 0.05, positive_replies: 4, paid: 0 }, {}, "weak_offer"],
      [
        {
          sends: 100,
          reply_rate: 0.01,
          paid: 2,
          revenue_gbp: 1000,
          cost_to_serve_gbp_per_month: 80,
        },
        {},
        "cost_to_serve_too_high",
      ],
      [{ sends: 100, reply_rate: 0.01 }, {}, "no_demand"],
    ];
    for (const [m, d, cls] of cases)
      expect(diagnoseFailure(c, base(m), diag(d), t).class).toBe(cls);
  });
});

describe("lifecycle on storage", () => {
  let storage: Storage;
  beforeEach(async () => {
    storage = await openSqliteStorage(":memory:");
    await proposeOpportunity(storage, compiled, { synthetic: true });
    await storage.portfolio.opportunities.approve(c.opportunity_id, c.version, "approval-test");
  });
  const touch = async (i: number, status: "sent" | "bounced" = "sent") => {
    await storage.touches.add({
      touch_id: `t${i}`,
      opportunity_id: c.opportunity_id,
      version: 1,
      node_run_id: null,
      business_id: `gb-ch:${String(10_000_000 + i)}`,
      contact_id: null,
      channel_id: "cold_email",
      inbox_id: null,
      market: "UK",
      region: null,
      arm_id: null,
      price_arm: null,
      holdout: false,
      basis: "corporate_b2b",
      compliance_pack: "uk@1",
      status,
      effect_key: null,
      dry_run: false,
      synthetic: false,
    });
  };
  it("moves through a stage on its exit rule, and writes assets on the exit", async () => {
    const now = new Date("2027-01-01T00:00:00Z");
    await startLifecycle(storage, c, now);
    for (let i = 0; i < 50; i++) await touch(i);
    for (const i of [1, 2])
      await storage.replies.add({
        reply_id: `r${i}`,
        touch_id: `t${i}`,
        mail_message_id: null,
        class: "positive",
        class_method: "rule",
        routed_to: null,
        synthetic: false,
        received_at: now.toISOString(),
      });
    const tr = await lifecycleTick(storage, {
      config: c,
      now: new Date(now.getTime() + 3 * 86_400_000),
      blocked: compiled.blocked_stages,
      problem_evidence: 0.5,
    });
    expect(tr).toMatchObject({ kind: "advance", to: "build_minimum" });
    expect((await storage.portfolio.opportunities.get(c.opportunity_id, 1))?.stage).toBe(
      "build_minimum",
    );
    const stages = await storage.portfolio.stages.list(c.opportunity_id, 1);
    expect(stages.map((s) => [s.stage, s.exit_result])).toEqual([
      ["smoke_test", "passed"],
      ["build_minimum", null],
    ]);
    expect(
      (await storage.portfolio.assets.forOpportunity(c.opportunity_id)).map((a) => a.kind),
    ).toEqual(["domain", "eval_set", "template"]);
  });
  it("kills on a kill rule after diagnosing; the diagnosis and assets are written", async () => {
    const now = new Date("2027-01-01T00:00:00Z");
    await startLifecycle(storage, c, now);
    for (let i = 0; i < 50; i++) await touch(i);
    // 61 days, nothing paid: "days_since_start > 60 && paid == 0".
    const tr = await lifecycleTick(storage, {
      config: c,
      now: new Date(now.getTime() + 61 * 86_400_000),
      blocked: compiled.blocked_stages,
      problem_evidence: 0.2,
    });
    expect(tr).toMatchObject({ kind: "end", result: "killed" });
    const row = await storage.portfolio.opportunities.get(c.opportunity_id, 1);
    expect([row?.stage, row?.status]).toEqual(["killed", "killed"]);
    const d = await storage.portfolio.diagnoses.list(c.opportunity_id);
    expect(d.map((x) => x.class)).toEqual(["no_demand"]);
    expect((await storage.portfolio.assets.forOpportunity(c.opportunity_id)).length).toBe(3);
  });
  it("never acts on an opportunity that isn't running (unsigned stays proposed)", async () => {
    const s2 = await openSqliteStorage(":memory:");
    await proposeOpportunity(s2, compiled, { synthetic: true });
    const tr = await lifecycleTick(s2, {
      config: c,
      now: new Date(),
      blocked: {},
      problem_evidence: 0,
    });
    expect(tr).toMatchObject({ kind: "stay" });
  });
});

describe("the rule grammar is never eval'ed (architecture)", () => {
  it("no file in packages/opportunity/src calls eval or new Function", () => {
    const dir = join(import.meta.dirname, "..");
    for (const f of readdirSync(dir).filter((x) => x.endsWith(".ts"))) {
      const src = readFileSync(join(dir, f), "utf8").replace(/\/\*[\s\S]*?\*\/|\/\/.*$/gm, "");
      expect(src, f).not.toMatch(/\beval\s*\(|new\s+Function\s*\(|\bFunction\s*\(/);
    }
  });
});
