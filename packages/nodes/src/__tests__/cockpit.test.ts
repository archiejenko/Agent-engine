import { loadDecisionsConfig, loadInfraConfig } from "@ae/config";
import { allocateForTest, decide, expireDecisions } from "@ae/infra";
import type { Storage, TouchRow } from "@ae/storage";
import { openSqliteStorage } from "@ae/storage/sqlite";
import { beforeEach, describe, expect, it } from "vitest";
import {
  crmDetail,
  FUNNEL_STEPS,
  HELD_TYPE,
  heldGroup,
  missionFor,
  missions,
  openHeldCards,
  tracks,
} from "../cockpit.ts";
import { seedTestOpportunity } from "../testing.ts";

/**
 * Outbound Phase 7 (PLAN-outbound.md §11 Phase 7): the cockpit's figures. A pass and a fail per rule:
 * the funnel counts and its cost per step, holdout hidden everywhere (rule 22), one batched held card per
 * campaign per day whose default changes nothing (rule 19), and real rows only in the tracks (rule 10).
 */

const infra = loadInfraConfig();
const NOW = new Date("2026-12-06T09:00:00Z");
const deps = (storage: Storage, now = NOW) => ({
  storage,
  cfg: infra,
  dcfg: loadDecisionsConfig(),
  now: () => now,
});
let storage: Storage;

const ids = (n: number, from = 30_000_000) =>
  Array.from({ length: n }, (_, i) => `gb-ch:${from + i}`);

async function campaign(businesses: string[], o: { synthetic?: boolean } = {}) {
  await seedTestOpportunity(storage);
  await storage.vault.businesses.putMany(
    businesses.map((id) => ({
      business_id: id,
      name: `Business ${id}`,
      name_normalised: `business ${id}`,
      market: "UK" as const,
      region: "ENG",
      status: "active",
      company_type: "ltd",
      industry_code: "43220",
      size_band: null,
      primary_domain: null,
      merged_into: null,
      source_run_id: null,
    })) as never,
  );
  await allocateForTest(storage, infra, businesses, {
    target: { opportunity_id: "opp_test", version: 1 },
    campaign: `p7_${crypto.randomUUID().slice(0, 6)}`,
    state: "approved",
    origin: "local",
    synthetic: o.synthetic ?? false,
  });
}

async function touch(
  id: string,
  n: string,
  o: { holdout?: boolean; dry?: boolean; synthetic?: boolean } = {},
) {
  const t: Omit<TouchRow, "created_at" | "sent_at"> = {
    touch_id: `tch_${n}`,
    opportunity_id: "opp_test",
    version: 1,
    node_run_id: null,
    business_id: id,
    contact_id: null,
    channel_id: "cold_email",
    inbox_id: null,
    market: "UK",
    region: "ENG",
    arm_id: null,
    price_arm: null,
    holdout: o.holdout ?? false,
    basis: "corporate_b2b",
    compliance_pack: "uk@2",
    status: "queued",
    effect_key: null,
    dry_run: o.dry ?? false,
    synthetic: o.synthetic ?? false,
    origin: "local",
  };
  await storage.touches.add(t);
  await storage.touches.setStatus(t.touch_id, "sent", { sent_at: NOW.toISOString() });
}

async function reply(touchId: string, cls: "positive" | "question" | "bounce") {
  await storage.replies.add({
    reply_id: `r_${touchId}_${cls}`,
    touch_id: touchId,
    mail_message_id: null,
    class: cls,
    class_method: "rule",
    routed_to: null,
    synthetic: false,
    received_at: NOW.toISOString(),
  } as never);
}

async function cost(id: string, node: string, amount: number, dry = false) {
  await storage.costEvents.add({
    event_id: `ce_${crypto.randomUUID()}`,
    at: NOW.toISOString(),
    run_id: null,
    graph_id: null,
    graph_version: null,
    node_id: node,
    task_id: null,
    opportunity_id: "opp_test",
    revenue_path: null,
    shape_fingerprint: null,
    mode: "live",
    category: "tool",
    unit: "call",
    quantity: 1,
    unit_price_gbp: amount,
    amount_gbp: amount,
    price_table_version: "test",
    synthetic: false,
    dry_run: dry,
    business_id: id,
  } as never);
}

beforeEach(async () => {
  storage = await openSqliteStorage(":memory:");
});

describe("Missions: the funnel and cost per step", () => {
  it("passes: counts each step and divides spend so far by the businesses at it", async () => {
    const [a, b, c] = ids(3);
    await campaign([a, b, c] as string[]);
    await touch(a as string, "a");
    await touch(b as string, "b");
    await reply("tch_a", "positive");
    await reply("tch_b", "bounce"); // a bounce isn't a reply
    await cost(a as string, "verify_email@1", 0.006);
    await cost(b as string, "verify_email@1", 0.006);
    await cost(a as string, "send@1", 0.001);
    await cost(c as string, "verify_email@1", 0.5, true); // a dry run: simulated, never real money
    const m = await missionFor(storage, "opp_test");
    if (!m) throw new Error("no mission");
    expect(m.funnel.map((f) => f.step)).toEqual([...FUNNEL_STEPS]);
    const step = (k: string) => m.funnel.find((f) => f.step === k);
    expect(step("approved")?.count).toBe(3);
    expect(step("sent")?.count).toBe(2);
    expect(step("replied")?.count).toBe(1);
    expect(step("positive")?.count).toBe(1);
    expect(step("valid")).toMatchObject({ cost_gbp: 0.012, simulated_gbp: 0.5 });
    // Spend so far at "sent" = 0.012 + 0.001 = 0.013, over 2 sent = 0.0065 each.
    expect(step("sent")).toMatchObject({ cost_gbp: 0.001, cost_per_gbp: 0.0065 });
    expect(m.spend).toEqual({ real_gbp: 0.013, simulated_gbp: 0.5 });
    // TAM isn't known for a campaign without cells: "not known", never 0.
    expect(step("tam")?.count).toBeNull();
  });

  it("fails: a simulated campaign isn't a mission unless asked (rule 10)", async () => {
    await campaign(ids(2), { synthetic: true });
    expect(await missions(storage)).toEqual([]);
    expect(await missions(storage, { includeSynthetic: true })).toHaveLength(1);
  });
});

describe("the holdout stays hidden (rule 22)", () => {
  it("fails: a holdout touch is never counted as sent, in a mission, a track or a CRM row", async () => {
    const [a, b] = ids(2);
    await campaign([a, b] as string[]);
    await touch(a as string, "a");
    await touch(b as string, "b", { holdout: true });
    await reply("tch_b", "positive");
    const m = await missionFor(storage, "opp_test");
    expect(m?.funnel.find((f) => f.step === "sent")?.count).toBe(1);
    expect(m?.funnel.find((f) => f.step === "replied")?.count).toBe(0);
    const t = await tracks(storage);
    expect(t.tracks.find((x) => x.origin === "local")).toMatchObject({ sends: 1, replies: 0 });
    const crm = await crmDetail(storage, b as string, { now: NOW });
    expect(crm.last_touch_at).toBeNull();
    expect(JSON.stringify([m, t, crm])).not.toMatch(/holdout/i);
  });

  it("passes: an ordinary touch is counted everywhere", async () => {
    const [a] = ids(1);
    await campaign([a] as string[]);
    await touch(a as string, "a");
    const crm = await crmDetail(storage, a as string, { now: NOW });
    expect(crm.last_touch_at).toBe(NOW.toISOString());
  });
});

describe("tracks: real sends only", () => {
  it("passes: reply rate = replies ÷ real sends; cost per sendable lead = spend ÷ sendable", async () => {
    const [a, b] = ids(2);
    await campaign([a, b] as string[]);
    for (const id of [a, b] as string[])
      await storage.campaignAllocations.setState("opp_test", id, "queued", {
        reason: "t",
        actor: "test",
        at: NOW.toISOString(),
      });
    await storage.campaignAllocations.setState("opp_test", a as string, "enriched", {
      reason: "t",
      actor: "test",
      at: NOW.toISOString(),
    });
    await touch(a as string, "a");
    await reply("tch_a", "question");
    await cost(a as string, "verify_email@1", 0.01);
    await cost(b as string, "verify_email@1", 0.01);
    const local = (await tracks(storage)).tracks.find((x) => x.origin === "local");
    expect(local).toMatchObject({
      allocated: 2,
      sendable: 1,
      sends: 1,
      replies: 1,
      reply_rate: 1,
      spend_gbp: 0.02,
      cost_per_sendable_gbp: 0.02,
    });
  });

  it("fails: a dry-run send isn't a send (no reply rate from simulations)", async () => {
    const [a] = ids(1);
    await campaign([a] as string[]);
    await touch(a as string, "a", { dry: true });
    const local = (await tracks(storage)).tracks.find((x) => x.origin === "local");
    expect(local).toMatchObject({ sends: 0, reply_rate: null });
  });
});

describe("held items: one batched card per campaign per day", () => {
  async function held(n: number, reason: string, from = 30_000_000) {
    const list = ids(n, from);
    await campaign(list);
    for (const id of list)
      await storage.campaignAllocations.setState("opp_test", id, "held", {
        reason,
        actor: "test",
        at: NOW.toISOString(),
      });
    return list;
  }

  it("heldGroup: catch-alls are address problems, comply/route are compliance, quarantine its own", () => {
    expect(heldGroup("verify:catchall")).toBe("address");
    expect(heldGroup("not_verified:unknown")).toBe("address");
    expect(heldGroup("comply:uk.free_mail")).toBe("compliance");
    expect(heldGroup("route:sme_letter")).toBe("compliance");
    expect(heldGroup("resolve:quarantined merge")).toBe("quarantine");
    expect(heldGroup("suppressed:opt_out")).toBe("suppressed");
  });

  it("passes: 3 held leads → ONE card, not three; none on the next tick while it's open", async () => {
    await held(3, "verify:catchall");
    const r = await openHeldCards(storage, { now: NOW });
    expect(r.opened).toEqual(["held:opp_test:2026-12-06"]);
    const cards = await storage.decisions.list({ status: "open", type: HELD_TYPE, limit: 10 });
    expect(cards).toHaveLength(1);
    expect(cards[0]?.context).toMatchObject({ groups: { address: 3 } });
    expect(cards[0]?.money_at_stake_gbp).toBe(0);
    expect((await openHeldCards(storage, { now: NOW })).opened).toEqual([]);
  });

  it("fails: the default (no answer) and 'keep' change nothing (rule 19)", async () => {
    const list = await held(2, "verify:catchall");
    await openHeldCards(storage, { now: NOW });
    const card = await storage.decisions.openFor(HELD_TYPE, "held:opp_test:2026-12-06");
    await expireDecisions({
      ...deps(storage, new Date(NOW.getTime() + 4 * 86_400_000)),
    } as never);
    expect((await storage.decisions.get(card?.id as string))?.status).toBe("defaulted");
    for (const id of list)
      expect((await storage.campaignAllocations.forBusiness(id))[0]?.state).toBe("held");
    // A new card can open once the old one is closed (the next day's).
    const next = await openHeldCards(storage, { now: new Date(NOW.getTime() + 4 * 86_400_000) });
    expect(next.opened).toEqual(["held:opp_test:2026-12-10"]);
    const again = await storage.decisions.openFor(HELD_TYPE, "held:opp_test:2026-12-10");
    await decide(deps(storage) as never, again?.id as string, "keep", "archie");
    for (const id of list)
      expect((await storage.campaignAllocations.forBusiness(id))[0]?.state).toBe("held");
  });

  it("passes: Archie's 'release' frees only the listed, still-held businesses", async () => {
    const list = await held(2, "verify:catchall");
    await openHeldCards(storage, { now: NOW });
    // One of them moved on since the card opened: it's left alone.
    await storage.campaignAllocations.setState("opp_test", list[1] as string, "released", {
      reason: "t",
      actor: "test",
      at: NOW.toISOString(),
    });
    const card = await storage.decisions.openFor(HELD_TYPE, "held:opp_test:2026-12-06");
    const x = await decide(deps(storage) as never, card?.id as string, "release", "archie");
    expect(x.approval_id).toBeTruthy();
    const events = await storage.campaignAllocations.events("opp_test", list[0] as string);
    expect(events.find((e) => e.to_state === "released")).toMatchObject({
      from_state: "held",
      actor: `decision:${card?.id}`,
    });
    expect((await storage.campaignAllocations.forBusiness(list[0] as string))[0]?.state).toBe(
      "released",
    );
  });
});
