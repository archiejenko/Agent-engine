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
import { type LadderEvidence, ladderStep } from "../ladder.ts";
import { autonomyLadderTick, LADDER_CARD_TYPE } from "../ladder-job.ts";

/**
 * v4 Phase 5 (4): the autonomy ladder per node, per opportunity (PLAN.md §5.5). Gate: demotion fires on
 * a synthetic breach within one tick. Also: research nodes stay at R0, D1 → S2 is automatic, V3 needs
 * Archie's recorded approval (rule 14), nothing climbs past the ceiling, and a real node never moves on
 * simulated data (rule 10).
 */
const cfg = loadAllocatorConfig();
const none: LadderEvidence = {
  drafts: 0,
  verifier_passed: 0,
  recent_verifier: [],
  decided: 0,
  approved_without_edit: 0,
  draft_blocks: 0,
  sends: 0,
  bounces: 0,
  complaints: 0,
  positives: 0,
  sample_reviewed: 0,
  sample_approved: 0,
  compliance_blocks: 0,
};
const step = (rung: Rung, e: Partial<LadderEvidence>, ceiling: Rung = "S2", days = 0) =>
  ladderStep(
    { node_id: "send", rung, ceiling, evidence: { ...none, ...e }, days_meeting_v3: days },
    cfg,
  );
const good = {
  drafts: 30,
  verifier_passed: 30,
  recent_verifier: Array(20).fill(true),
  decided: 30,
  approved_without_edit: 28,
};

describe("ladderStep (pure)", () => {
  it("research nodes stay at R0; a research node above R0 goes straight back", () => {
    expect(
      ladderStep(
        { node_id: "brief", rung: "R0", ceiling: "S2", evidence: none, days_meeting_v3: 0 },
        cfg,
      ).kind,
    ).toBe("stay");
    expect(
      ladderStep(
        { node_id: "brief", rung: "D1", ceiling: "S2", evidence: none, days_meeting_v3: 0 },
        cfg,
      ),
    ).toMatchObject({ kind: "demote", to: "R0" });
  });

  it("D1 → S2 is automatic at 30 drafts, ≥95% verifier, ≥90% approve-without-edit, no blocks", () => {
    expect(step("D1", good)).toMatchObject({ kind: "promote", to: "S2" });
    expect(step("D1", { ...good, drafts: 29 }).kind).toBe("stay");
    expect(step("D1", { ...good, approved_without_edit: 26 }).kind).toBe("stay"); // 86.7%
    expect(step("D1", { ...good, verifier_passed: 28 }).kind).toBe("stay"); // 93.3%
    expect(step("D1", { ...good, draft_blocks: 1 }).kind).toBe("stay");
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
    // V3 also needs sample review and positives; sample review isn't built yet, so the rules can't be met.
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
