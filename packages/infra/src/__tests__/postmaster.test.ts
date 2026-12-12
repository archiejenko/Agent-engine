import { loadDecisionsConfig, loadInfraConfig } from "@ae/config";
import type { Storage } from "@ae/storage";
import { openSqliteStorage } from "@ae/storage/sqlite";
import { beforeEach, describe, expect, it } from "vitest";
import { type DecisionDeps, decide, expireDecisions } from "../decisions.ts";
import { isoWeek, openPostmasterCards } from "../postmaster.ts";

/**
 * v4 Phase 4, Archie's addition 3 (2026-12-02): a weekly card per sending domain asks for the Google
 * Postmaster spam rate. 0.1% or more, or no answer, pauses that domain's inboxes (rule 19).
 */
let storage: Storage;
let now: Date;
let d: DecisionDeps;
const health = async () =>
  Object.fromEntries((await storage.guardrails.inboxes.list()).map((i) => [i.inbox_id, i.health]));

beforeEach(async () => {
  storage = await openSqliteStorage(":memory:");
  now = new Date("2026-12-07T09:00:00.000Z"); // a Monday
  d = { storage, cfg: loadInfraConfig(), dcfg: loadDecisionsConfig(), now: () => now };
  const warm = new Date(now.getTime() - 40 * 86_400_000).toISOString();
  for (const [id, domain] of [
    ["a1", "alpha.example"],
    ["a2", "alpha.example"],
    ["b1", "beta.example"],
  ] as const) {
    await storage.guardrails.inboxes.add({
      inbox_id: id,
      domain,
      market: "UK",
      warmup_started_at: warm,
    });
    await storage.guardrails.inboxes.setHealth(id, "ok", 40);
  }
});

const card = async (domain: string) =>
  (await storage.decisions.list({ type: "postmaster_spam_rate", limit: 50 })).find(
    (x) => (x.context as { domain: string }).domain === domain,
  );

describe("the weekly Postmaster card (addition 3)", () => {
  it("opens one card per sending domain per week, never two", async () => {
    expect(await openPostmasterCards(storage, d.dcfg, now)).toBe(2);
    expect(await openPostmasterCards(storage, d.dcfg, now)).toBe(0);
    const x = await card("alpha.example");
    await decide(d, x?.id as string, "under", "archie");
    // Answered this week: still not asked again until next week.
    expect(
      await openPostmasterCards(storage, d.dcfg, new Date(now.getTime() + 3 * 86_400_000)),
    ).toBe(0);
    expect(
      await openPostmasterCards(storage, d.dcfg, new Date(now.getTime() + 7 * 86_400_000)),
    ).toBe(2);
    expect(isoWeek(now)).toBe("2026-W50");
  });
  it("0.1% or more pauses every inbox on that domain (and only that domain), with a breaker card", async () => {
    await openPostmasterCards(storage, d.dcfg, now);
    await decide(d, (await card("alpha.example"))?.id as string, "pause", "archie");
    expect(await health()).toEqual({ a1: "paused", a2: "paused", b1: "ok" });
    const breakers = await storage.decisions.list({ type: "breaker", limit: 10 });
    expect(breakers).toHaveLength(1);
    expect(breakers[0]?.safe_default).toBe("stay_paused");
  });
  it("under 0.1% or no data changes nothing", async () => {
    await openPostmasterCards(storage, d.dcfg, now);
    await decide(d, (await card("alpha.example"))?.id as string, "under", "archie");
    await decide(d, (await card("beta.example"))?.id as string, "no_data", "archie");
    expect(await health()).toEqual({ a1: "ok", a2: "ok", b1: "ok" });
  });
  it("no answer by the deadline pauses the domain (a safe default sends nothing), recorded as defaulted", async () => {
    await openPostmasterCards(storage, d.dcfg, now);
    now = new Date(now.getTime() + 73 * 3_600_000);
    expect(await expireDecisions(d)).toBe(2);
    expect(await health()).toEqual({ a1: "paused", a2: "paused", b1: "paused" });
    const x = await card("alpha.example");
    expect(x?.status).toBe("defaulted");
    expect(x?.approval_id).toBeNull();
  });
  it("only Archie's recorded 'resume' on the breaker card resumes the inboxes; a default keeps them paused", async () => {
    await openPostmasterCards(storage, d.dcfg, now);
    await decide(d, (await card("alpha.example"))?.id as string, "pause", "archie");
    await decide(d, (await card("beta.example"))?.id as string, "pause", "archie");
    const [first, second] = await storage.decisions.list({ type: "breaker", limit: 10 });
    await decide(d, first?.id as string, "resume", "archie");
    const resumed = (first?.context as { domain: string } | undefined)?.domain;
    now = new Date(now.getTime() + 80 * 3_600_000);
    await expireDecisions(d); // the second card defaults to "stay_paused"
    const h = await health();
    for (const i of await storage.guardrails.inboxes.list())
      expect(h[i.inbox_id]).toBe(i.domain === resumed ? "ok" : "paused");
    expect(second?.id).toBeTruthy();
  });
});
