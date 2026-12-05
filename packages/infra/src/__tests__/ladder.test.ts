import {
  loadAllocatorConfig,
  loadDecisionsConfig,
  loadGraphPolicy,
  loadInfraConfig,
  loadMarketPacksConfig,
  loadModelsConfig,
  rawOpportunity1,
} from "@ae/config";
import { exportNodeLibrary, fixtureLibrary } from "@ae/graph";
import { compileOpportunity, proposeOpportunity } from "@ae/opportunity";
import type { Rung, Storage } from "@ae/storage";
import { openSqliteStorage } from "@ae/storage/sqlite";
import { beforeEach, describe, expect, it } from "vitest";
import { type DecisionDeps, decide } from "../decisions.ts";
import { type LadderEvidence, ladderEvidence, ladderStep, NO_EVIDENCE } from "../ladder.ts";
import { autonomyLadderTick, LADDER_CARD_TYPE } from "../ladder-job.ts";
import { SAMPLE_CARD_TYPE } from "../spot-check.ts";

/**
 * v4 Phase 5 (4): the autonomy ladder per node, per opportunity (PLAN.md §5.5). Gate: demotion fires on
 * a synthetic breach within one tick. Also: research nodes stay at R0, D1 → S2 is automatic, V3 needs
 * Archie's recorded approval (rule 14), nothing climbs past the ceiling, and a real node never moves on
 * simulated data (rule 10).
 */
const cfg = loadAllocatorConfig();
const none: LadderEvidence = NO_EVIDENCE;
/** One step; promotion evidence is the same as demotion evidence unless given. */
const step = (
  rung: Rung,
  e: Partial<LadderEvidence>,
  ceiling: Rung = "S2",
  days = 0,
  p?: Partial<LadderEvidence>,
) =>
  ladderStep(
    {
      node_id: "send",
      rung,
      ceiling,
      evidence: { ...none, ...e },
      promotion: { ...none, ...(p ?? e) },
      days_meeting_v3: days,
    },
    cfg,
  );
/** Archie's lock met exactly: 50 real sends, 5 of 50 approvals edited (10%), no breaches. */
const good: Partial<LadderEvidence> = {
  drafts: 50,
  verifier_passed: 50,
  recent_verifier: Array(20).fill(true),
  decided: 50,
  approvals: 50,
  edits: 5,
  approved_without_edit: 45,
  sends: 50,
};

describe("ladderStep (pure)", () => {
  it("research nodes stay at R0; a research node above R0 goes straight back", () => {
    expect(
      ladderStep(
        {
          node_id: "brief",
          rung: "R0",
          ceiling: "S2",
          evidence: none,
          promotion: none,
          days_meeting_v3: 0,
        },
        cfg,
      ).kind,
    ).toBe("stay");
    expect(
      ladderStep(
        {
          node_id: "brief",
          rung: "D1",
          ceiling: "S2",
          evidence: none,
          promotion: none,
          days_meeting_v3: 0,
        },
        cfg,
      ),
    ).toMatchObject({ kind: "demote", to: "R0" });
  });

  it("D1 → S2 is locked until 50 real sends, edit rate ≤ 10%, and zero comply, verify or complaint breaches", () => {
    expect(step("D1", good)).toMatchObject({ kind: "promote", to: "S2" });
    expect(step("D1", { ...good, sends: 49 })).toMatchObject({
      kind: "stay",
      reason: expect.stringMatching(/locked: 49\/50 real sends/),
    });
    expect(step("D1", { ...good, edits: 6 }).kind).toBe("stay"); // 12% of 50
    expect(step("D1", { ...good, approvals: 0, edits: 0 }).kind).toBe("stay"); // no approvals yet
    expect(step("D1", { ...good, draft_blocks: 1 }).kind).toBe("stay"); // a comply breach
    expect(step("D1", { ...good, verify_failures: 1 }).kind).toBe("stay"); // a fact-check breach
    expect(step("D1", { ...good, complaints: 1 }).kind).toBe("stay"); // a complaint
    expect(step("D1", { ...good, approved_without_edit: 40 }).kind).toBe("stay"); // 80%
  });

  it("promotion reads only the promotion evidence: great demotion evidence can't unlock S2", () => {
    expect(
      step("D1", { ...good, sends: 500, approvals: 500, decided: 500 }, "S2", 0, {}).kind,
    ).toBe("stay");
  });

  it("never past the ceiling: at a 'draft' ceiling D1 stays; above it, straight down", () => {
    expect(step("D1", good, "D1").kind).toBe("stay");
    expect(step("S2", {}, "D1")).toMatchObject({ kind: "demote", to: "D1" });
  });

  it("demotion is immediate on any breach: bounce ≥3%, complaints ≥0.08%, verifier <90% of the last 20, a compliance block", () => {
    expect(step("S2", { sends: 100, bounces: 3 })).toMatchObject({ kind: "demote", to: "D1" });
    expect(step("S2", { sends: 100, bounces: 2 }).kind).toBe("stay");
    expect(step("S2", { sends: 2000, complaints: 2 })).toMatchObject({ kind: "demote", to: "D1" });
    expect(
      step("S2", { recent_verifier: [...Array(17).fill(true), false, false, false] }),
    ).toMatchObject({ kind: "demote" }); // 85%
    expect(step("S2", { compliance_blocks: 1 })).toMatchObject({ kind: "demote", to: "D1" });
    expect(step("V3", { sends: 100, bounces: 5 }, "V3")).toMatchObject({
      kind: "demote",
      to: "S2",
    });
  });

  it("S2 → V3 is never a move by itself: after 30 days meeting the rules it asks Archie", () => {
    const v3 = {
      sends: 300,
      bounces: 3,
      complaints: 0,
      positives: 6,
      sample_reviewed: 60,
      sample_approved: 59,
    };
    expect(step("S2", v3, "V3", 29).kind).toBe("stay");
    expect(step("S2", v3, "V3", 30)).toMatchObject({ kind: "ask_archie", to: "V3" });
    expect(step("S2", v3, "S2", 90).kind).toBe("stay"); // ceiling send_sample
  });
});

// ---- the job, on the ledgers

let storage: Storage;
let d: DecisionDeps;
const NOW = new Date("2027-03-01T09:00:00.000Z");

async function add(id: string, o: { synthetic: boolean; ceiling?: string }) {
  const policy = loadGraphPolicy();
  const live = await exportNodeLibrary({
    tools: [],
    models: loadModelsConfig(),
    playbooks: [],
    policy,
  });
  const raw = structuredClone(rawOpportunity1()) as Record<string, unknown>;
  raw.opportunity_id = id;
  if (o.ceiling) raw.autonomy_ceiling = o.ceiling;
  const r = await compileOpportunity(raw, {
    library: { ...fixtureLibrary(policy), nodes: live.nodes },
    policy,
    infra: loadInfraConfig(),
    packs: loadMarketPacksConfig(),
    purpose: "dry_run",
  });
  await proposeOpportunity(storage, r, { synthetic: o.synthetic });
  await storage.portfolio.opportunities.setStatus(id, 1, "running");
}

async function setRung(id: string, node: string, rung: Rung, synthetic: boolean, since = NOW) {
  await storage.nodeRungs.move({
    event_id: crypto.randomUUID(),
    opportunity_id: id,
    version: 1,
    node_id: node,
    from_rung: rung,
    to_rung: rung,
    direction: "init",
    reason: "test",
    evidence: {},
    approval_id: null,
    synthetic,
    at: since.toISOString(),
  });
}

let k = 0;
async function sends(id: string, n: number, bounced: number, synthetic: boolean) {
  for (let i = 0; i < n; i++) {
    const t = `ct_${++k}`;
    await storage.touches.add({
      touch_id: t,
      opportunity_id: id,
      version: 1,
      node_run_id: null,
      business_id: `gb-ch:${String(k).padStart(8, "0")}`,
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
      synthetic,
    });
    await storage.touches.setStatus(t, i < bounced ? "bounced" : "sent", {
      sent_at: NOW.toISOString(),
    });
  }
}

beforeEach(async () => {
  storage = await openSqliteStorage(":memory:");
  d = { storage, cfg: loadInfraConfig(), dcfg: loadDecisionsConfig(), now: () => NOW };
  k = 0;
});

const rungs = async (id: string) =>
  Object.fromEntries(
    (await storage.nodeRungs.forOpportunity(id, 1)).map((r) => [r.node_id, r.rung]),
  );

describe("the ladder tick", () => {
  it("gives every graph node a rung: send starts at D1, research nodes at R0", async () => {
    await add("opp_one", { synthetic: false });
    await autonomyLadderTick(storage, { dcfg: d.dcfg, now: NOW });
    expect(await rungs("opp_one")).toEqual({
      detect: "R0",
      brief: "R0",
      write: "R0",
      check: "R0",
      comply: "R0",
      suppression: "R0",
      cooldown: "R0",
      send: "D1",
    });
  });

  it("GATE: a synthetic breach demotes the node within one tick, with an alert and its evidence", async () => {
    await add("opp_sim", { synthetic: true });
    await setRung("opp_sim", "send", "S2", true);
    await sends("opp_sim", 50, 2, true); // 4% bounces ≥ 3%
    await autonomyLadderTick(storage, { dcfg: d.dcfg, now: NOW });
    expect((await rungs("opp_sim")).send).toBe("D1");
    const [ev] = await storage.nodeRungs.events("opp_sim", 1, "send");
    expect(ev).toMatchObject({ from_rung: "S2", to_rung: "D1", direction: "demote" });
    expect(ev?.reason).toMatch(/bounce rate 4\.0%/);
    expect(ev?.evidence).toMatchObject({ sends: 50, bounces: 2 });
    const alerts = await storage.alerts.list({ limit: 10 });
    expect(alerts.some((a) => a.kind === "autonomy_demoted")).toBe(true);
  });

  it("a real node is never moved by simulated rows (rule 10)", async () => {
    await add("opp_real", { synthetic: false });
    await setRung("opp_real", "send", "S2", false);
    await sends("opp_real", 50, 10, true); // synthetic bounces on a real opportunity: ignored
    await sends("opp_real", 50, 0, false);
    await autonomyLadderTick(storage, { dcfg: d.dcfg, now: NOW });
    expect((await rungs("opp_real")).send).toBe("S2");
    await sends("opp_real", 10, 3, false); // real: 3 / 60 = 5%
    await autonomyLadderTick(storage, { dcfg: d.dcfg, now: NOW });
    expect((await rungs("opp_real")).send).toBe("D1");
  });

  it("V3 only with Archie's recorded approval: a card, never a move; a default changes nothing", async () => {
    await add("opp_vol", { synthetic: false, ceiling: "volume" });
    const since = new Date(NOW.getTime() - 31 * 86_400_000);
    await setRung("opp_vol", "send", "S2", false, since);
    await sends("opp_vol", 250, 0, false);
    // V3 also needs real sends (tasks on live runs) with sample reviews and positives: these bare
    // touches have no live task, so promotion evidence doesn't count them.
    await autonomyLadderTick(storage, { dcfg: d.dcfg, now: NOW });
    expect((await rungs("opp_vol")).send).toBe("S2");
    expect(await storage.decisions.list({ type: LADDER_CARD_TYPE, limit: 10 })).toHaveLength(0);
    // A card (as the tick would open it once the rules are met): only a recorded approve moves it.
    const card = await storage.decisions.open({
      type: LADDER_CARD_TYPE,
      source_ref: "ladder:opp_vol@1:send",
      summary: "move send to V3?",
      money_at_stake_gbp: 0,
      money_kind: "none",
      options: [
        { key: "approve", label: "Approve volume", effect: "" },
        { key: "stay", label: "Stay at S2", effect: "" },
      ],
      recommended: "stay",
      safe_default: "stay",
      deadline: new Date(NOW.getTime() + 86_400_000).toISOString(),
      context: { opportunity_id: "opp_vol", version: 1, node_id: "send" },
      synthetic: false,
    });
    await decide(d, card.id, "stay", "archie");
    expect((await rungs("opp_vol")).send).toBe("S2");
    const card2 = await storage.decisions.open({
      ...card,
      source_ref: "ladder:opp_vol@1:send#2",
    } as never);
    await decide(d, card2.id, "approve", "archie");
    expect((await rungs("opp_vol")).send).toBe("V3");
    const evs = await storage.nodeRungs.events("opp_vol", 1, "send");
    expect(evs.at(-1)?.approval_id).toBeTruthy();
  });
});

// ---- Archie's lock (2026-12-04): promotion evidence is real sends only

type Kind = "real" | "synthetic" | "dry_run" | "sandbox" | "probe" | "holdout";
let m = 0;
/** One opportunity draft on the ledgers: graph run, touch, task state, Archie's answer, the send. */
async function draft(
  opp: string,
  kind: Kind,
  o: {
    decision?: "approve" | "edit" | "reject";
    verified?: boolean;
    allowed?: boolean;
    complaint?: boolean;
  } = {},
) {
  const i = ++m;
  const runId = crypto.randomUUID();
  const touchId = `lt_${i}`;
  const synthetic = kind === "synthetic";
  await storage.graphRuns.add({
    run_id: runId,
    graph_id: `opportunity:${opp}`,
    version: 1,
    instance_id: null,
    mode: kind === "sandbox" ? "sandbox" : kind === "probe" ? "probe" : "live",
    status: "done",
    started_at: NOW.toISOString(),
    synthetic,
  });
  await storage.touches.add({
    touch_id: touchId,
    opportunity_id: opp,
    version: 1,
    node_run_id: null,
    business_id: `gb-ch:${String(90_000_000 + i)}`,
    contact_id: null,
    channel_id: "cold_email",
    inbox_id: null,
    market: "UK",
    region: "ENG",
    arm_id: null,
    price_arm: "P1",
    holdout: kind === "holdout",
    basis: "corporate_b2b",
    compliance_pack: "uk@1",
    status: "queued",
    effect_key: null,
    dry_run: kind === "dry_run",
    synthetic,
  });
  const task_id = crypto.randomUUID();
  await storage.tasks.insertIdempotent({
    task_id,
    idempotency_key: task_id,
    playbook: "sme_outreach",
    playbook_version: 2,
    revenue_path: "sme_outreach",
    source_ref: `opportunity:${opp}`,
    lane: "open",
    autonomy: "L1",
    status: "done",
    budget_gbp: 0.4,
    revenue_gbp: 0,
    cost_gbp: 0,
    priority: "outreach",
    state: {
      opportunity_touch: { opportunity_id: opp, touch_id: touchId },
      graph_run: { run_id: runId, instance_id: runId, graph_id: `opportunity:${opp}`, version: 1 },
      opportunity_review: {
        draft: { subject: "s", body: "b" },
        verify_report: { passed: o.verified ?? true },
        comply_report: { allow: o.allowed ?? true, pack: "uk@1", blocked_by: [] },
        touch: { touch_id: touchId, opportunity_id: opp, version: 1, holdout: kind === "holdout" },
      },
    },
    synthetic,
  });
  const decision = o.decision ?? "approve";
  await storage.approvals.add({
    task_id,
    step_id: "approve",
    item_shown: {},
    decision,
    edited_text: decision === "edit" ? "edited" : null,
  });
  if (decision !== "reject" && (o.allowed ?? true))
    await storage.touches.setStatus(touchId, "sent", { sent_at: NOW.toISOString() });
  if (o.complaint)
    await storage.replies.add({
      reply_id: `rp_${i}`,
      touch_id: touchId,
      mail_message_id: null,
      class: "complaint",
      class_method: "rule",
      routed_to: null,
      synthetic,
      received_at: NOW.toISOString(),
    });
  return { task_id, touchId };
}

describe("Archie's S2 lock on the ledgers", () => {
  it("GATE: promotion evidence excludes synthetic, dry-run, sandbox, probe and holdout sends", async () => {
    await add("opp_lock", { synthetic: false });
    // 60 flawless drafts of every excluded kind: none of them may unlock S2.
    for (const kind of ["synthetic", "dry_run", "sandbox", "probe", "holdout"] as const)
      for (let i = 0; i < 60; i++) await draft("opp_lock", kind);
    const p = await ladderEvidence(
      storage,
      { opportunity_id: "opp_lock" },
      { synthetic: false, promotion: true },
    );
    expect(p).toMatchObject({ drafts: 0, sends: 0, approvals: 0, decided: 0 });
    await autonomyLadderTick(storage, { dcfg: d.dcfg, now: NOW });
    expect((await rungs("opp_lock")).send).toBe("D1");

    // 49 real sends: still locked; the 50th unlocks it, and the move records the real evidence.
    for (let i = 0; i < 49; i++) await draft("opp_lock", "real");
    await autonomyLadderTick(storage, { dcfg: d.dcfg, now: NOW });
    expect((await rungs("opp_lock")).send).toBe("D1");
    await draft("opp_lock", "real");
    await autonomyLadderTick(storage, { dcfg: d.dcfg, now: NOW });
    expect((await rungs("opp_lock")).send).toBe("S2");
    const ev = (await storage.nodeRungs.events("opp_lock", 1, "send")).at(-1);
    expect(ev).toMatchObject({ from_rung: "D1", to_rung: "S2", direction: "promote" });
    expect(ev?.evidence).toMatchObject({ sends: 50, approvals: 50, edits: 0, drafts: 50 });
  });

  it("a real edit rate above 10%, or one real comply, fact-check or complaint breach, keeps it locked", async () => {
    const cases: [string, Parameters<typeof draft>[2]][] = [
      ["opp_edits", { decision: "edit" }],
      ["opp_comply", { allowed: false }],
      ["opp_verify", { verified: false }],
      ["opp_complaint", { complaint: true }],
    ];
    for (const [opp, bad] of cases) {
      await add(opp, { synthetic: false });
      const n = opp === "opp_edits" ? 6 : 1; // 6 edits of 56 approvals = 10.7%
      for (let i = 0; i < 50; i++) await draft(opp, "real");
      for (let i = 0; i < n; i++) await draft(opp, "real", bad);
      await autonomyLadderTick(storage, { dcfg: d.dcfg, now: NOW });
      expect((await rungs(opp)).send, opp).toBe("D1");
    }
    // 5 edits of 55 approvals (9.1%) is within the lock.
    await add("opp_ok", { synthetic: false });
    for (let i = 0; i < 50; i++) await draft("opp_ok", "real");
    for (let i = 0; i < 5; i++) await draft("opp_ok", "real", { decision: "edit" });
    await autonomyLadderTick(storage, { dcfg: d.dcfg, now: NOW });
    expect((await rungs("opp_ok")).send).toBe("S2");
  });
});

// ---- Archie (2026-12-05): unanswered Sample review cards demote the send node

describe("Sample review cards left unanswered", () => {
  let c = 0;
  /** A Sample review card that closed at `at`: answered by Archie, or left to default (null). */
  async function sampleCard(opp: string, at: Date, answer: "looks_right" | "skip" | null) {
    const card = await storage.decisions.open({
      type: SAMPLE_CARD_TYPE,
      source_ref: `spot:t${++c}`,
      summary: "sample",
      money_at_stake_gbp: 0,
      money_kind: "none",
      options: [
        { key: "looks_right", label: "Looks right", effect: "" },
        { key: "problem", label: "Something's wrong", effect: "" },
        { key: "skip", label: "Skip", effect: "" },
      ],
      recommended: "skip",
      safe_default: "skip",
      deadline: at.toISOString(),
      context: { opportunity_id: opp, version: 1, touch_id: `x${c}`, task_id: `t${c}` },
      synthetic: false,
    });
    await storage.decisions.close(card.id, {
      status: answer ? "decided" : "defaulted",
      chosen_option: answer ?? "skip",
      decided_by: answer ? "archie" : "default",
      at: at.toISOString(),
    });
  }
  const day = 86_400_000;

  it("GATE: fewer than half answered in the rolling 7 days drops send to D1 on the next tick, with one alert saying why", async () => {
    await add("opp_quiet", { synthetic: false });
    await setRung("opp_quiet", "send", "S2", false);
    // Two answered (one of them "Skip", still an answer), two defaulted: exactly half, so it stays.
    await sampleCard("opp_quiet", new Date(NOW.getTime() - 2 * day), "looks_right");
    await sampleCard("opp_quiet", new Date(NOW.getTime() - 3 * day), "skip");
    await sampleCard("opp_quiet", new Date(NOW.getTime() - 1 * day), null);
    await sampleCard("opp_quiet", new Date(NOW.getTime() - 1 * day), null);
    // Cards that closed before the window don't count, answered or not.
    await sampleCard("opp_quiet", new Date(NOW.getTime() - 9 * day), null);
    await autonomyLadderTick(storage, { dcfg: d.dcfg, now: NOW });
    expect((await rungs("opp_quiet")).send).toBe("S2");

    // One more defaulted inside the window: 2 of 5 answered (40%) → back to drafts.
    await sampleCard("opp_quiet", NOW, null);
    await autonomyLadderTick(storage, { dcfg: d.dcfg, now: NOW });
    expect((await rungs("opp_quiet")).send).toBe("D1");
    const alerts = (await storage.alerts.list({ limit: 50 })).filter(
      (a) => a.kind === "autonomy_demoted",
    );
    expect(alerts).toHaveLength(1);
    expect(alerts[0]?.message).toMatch(
      /only 2 of 5 Sample review cards answered in the last 7 days \(fewer than 50%\)/,
    );
    // The next tick doesn't demote or alert again.
    await autonomyLadderTick(storage, { dcfg: d.dcfg, now: NOW });
    expect(
      (await storage.alerts.list({ limit: 50 })).filter((a) => a.kind === "autonomy_demoted"),
    ).toHaveLength(1);
  });
});
