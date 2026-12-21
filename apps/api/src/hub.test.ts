import { loadInfraConfig, loadOffersConfig, loadSendRulesConfig } from "@ae/config";
import { allocateForTest } from "@ae/infra";
import type { Storage } from "@ae/storage";
import { openSqliteStorage } from "@ae/storage/sqlite";
import { beforeEach, describe, expect, it } from "vitest";
import { createApp } from "./app.ts";
import { business, holdLeads, seedHubFixtures, sendAndReply } from "./gates/ui-hub-fixtures.ts";
import { agentState, goLiveBlockers, type HubView, hubView } from "./hub.ts";

/**
 * UI Phase 1 (PLAN-ui.md): GET /api/hub and the "Blocked by you" card. The card lists the LIA, the
 * notice page, the booking link, letters and the placeholder price, each with the leads it holds
 * (Archie, 2026-12-19). Every count is real rows only; holdout and simulated rows never count.
 */
const AT = "2026-12-19T10:00:00.000Z";
let storage: Storage;

const hold = (ids: string[], reason: string, o: { synthetic?: boolean } = {}) =>
  holdLeads(storage, ids, reason, { ...o, at: AT });
const positiveReply = (
  opp: { opportunity_id: string; version: number },
  id: string,
  o: { holdout?: boolean; dry_run?: boolean; synthetic?: boolean } = {},
) => sendAndReply(storage, opp, id, { ...o, at: AT, reply: "positive" });

beforeEach(async () => {
  storage = await openSqliteStorage(":memory:");
});

describe("Blocked by you (goLiveBlockers)", () => {
  it("an empty database: all five settings listed, each holding 0 leads", async () => {
    const b = await goLiveBlockers(storage);
    expect(b.items.map((x) => x.key)).toEqual([
      "lia",
      "notice_url",
      "letters",
      "booking_link",
      "price",
    ]);
    expect(b.items.every((x) => x.leads === 0)).toBe(true);
    expect(b.leads_held).toBe(0);
  });

  it("reads each setting from config, never a hardcoded value", async () => {
    const cfg = loadSendRulesConfig();
    const offers = loadOffersConfig();
    const b = await goLiveBlockers(storage, { cfg, offers });
    // Today's config: nothing set yet, and web_build's £149 is an assumed placeholder.
    expect(b.open).toBe(5);
    const web = offers.offers.find((o) => o.offer_id === "web_build");
    expect(b.items.find((x) => x.key === "price")?.title).toBe(
      `Placeholder price: ${web?.name} £${web?.price_gbp} (assumed)`,
    );
    expect(web?.price_gbp).toBe(149);

    // Fill every setting in: every item flips to set and nothing is held.
    const done = await goLiveBlockers(storage, {
      cfg: {
        ...cfg,
        lia_ref: "LIA-2026-01",
        named_person: { notice_url: "https://example.test/notice" },
        letters: { allowed: true, offers: ["web_build"] },
        reply: { ...cfg.reply, booking_url: "https://example.test/book" },
      },
      offers: { ...offers, offers: offers.offers.map((o) => ({ ...o, assumed: false })) },
    });
    expect(done.items.map((x) => x.status)).toEqual(["set", "set", "set", "set", "set"]);
    expect(done.open).toBe(0);
    expect(done.leads_held).toBe(0);
  });

  it("counts the leads each setting holds; a lead held by two settings counts once", async () => {
    await storage.vault.businesses.putMany([
      business("gb-ch:00000001", "UK"),
      business("gb-ch:00000002", "UK"),
      business("gb-ch:00000003", "UK"),
      business("us-fl:L00000004", "US"),
      business("gb-ch:00000005", "UK"),
    ]);
    await hold(["gb-ch:00000001", "gb-ch:00000002"], "comply:named_person_switch");
    await hold(["gb-ch:00000003"], "route:held");
    // A US lead held for the same route reason isn't a letter lead.
    await hold(["us-fl:L00000004"], "route:held");
    // Simulated held leads never count.
    await hold(["gb-ch:00000005"], "comply:named_person_switch", { synthetic: true });

    const b = await goLiveBlockers(storage);
    const leads = Object.fromEntries(b.items.map((x) => [x.key, x.leads]));
    expect(leads).toEqual({ lia: 2, notice_url: 2, letters: 1, booking_link: 0, price: 0 });
    expect(b.leads_held).toBe(3);
  });

  it("positive replies wait on the booking link and the price; holdout and dry runs never count", async () => {
    const ids = ["gb-ch:00000011", "gb-ch:00000012", "gb-ch:00000013", "gb-ch:00000014"];
    const opp = await allocateForTest(storage, loadInfraConfig(), ids, { state: "queued" });
    await positiveReply(opp, ids[0] as string);
    await positiveReply(opp, ids[1] as string, { holdout: true });
    await positiveReply(opp, ids[2] as string, { dry_run: true });
    await positiveReply(opp, ids[3] as string, { synthetic: true });
    const b = await goLiveBlockers(storage);
    expect(b.items.find((x) => x.key === "booking_link")?.leads).toBe(1);
    expect(b.items.find((x) => x.key === "price")?.leads).toBe(1);
    expect(b.leads_held).toBe(1);
  });
});

describe("GET /api/hub", () => {
  it("answers on an empty database with every section, all counted in code", async () => {
    const app = createApp({ runtime: "node", storage: () => storage });
    const r = await app.request("/api/hub");
    expect(r.status).toBe(200);
    const h = (await r.json()) as HubView;
    expect(h.synthetic_included).toBe(false);
    expect(h.engine.dry_run).toBe(true);
    expect(h.blocked.items).toHaveLength(5);
    expect(h.money.binding_cap).toBe("global");
    expect(h.money.cap_gbp).toBe(loadInfraConfig().caps.global_per_day_gbp);
    expect(h.money.spent_today_gbp).toBe(0);
    expect(h.money.held_gbp).toBeNull();
    expect(h.agents.map((a) => a.id).length).toBe(7);
    expect(h.pipeline.funnel.map((f) => f.label)).toEqual([
      "Mapped",
      "Allocated",
      "Verified",
      "Sent",
      "Replied",
      "Positive",
      "Customer",
    ]);
    expect(h.pipeline.reply_rate).toBeNull();
    expect(h.lead_sources.rows.map((x) => [x.origin, x.share])).toEqual([
      ["icp", 0.4],
      ["signal", 0.3],
      ["local", 0.3],
    ]);
    expect(h.lead_sources.target_sends).toBe(
      loadSendRulesConfig().queue.bandit_after_sends_per_origin,
    );
  });

  it("refuses a bad query", async () => {
    const app = createApp({ runtime: "node", storage: () => storage });
    expect((await app.request("/api/hub?synthetic=yes")).status).toBe(400);
  });

  it("is read-only: GET changes nothing and there is no write route", async () => {
    const app = createApp({ runtime: "node", storage: () => storage });
    await app.request("/api/hub");
    expect((await storage.decisions.list({ limit: 10 })).length).toBe(0);
    expect((await app.request("/api/hub", { method: "POST" })).status).toBe(404);
  });
});

describe("the Hub on a seeded world", () => {
  it("counts blockers, agents and the funnel in code; the holdout reply is never counted", async () => {
    const now = new Date("2026-12-19T12:00:00.000Z");
    await seedHubFixtures(storage, now);
    const h = await hubView(storage, { now });
    const leads = Object.fromEntries(h.blocked.items.map((x) => [x.key, x.leads]));
    expect(leads).toEqual({ lia: 5, notice_url: 5, letters: 2, booking_link: 1, price: 1 });
    expect(h.blocked.leads_held).toBe(8);
    const state = Object.fromEntries(h.agents.map((a) => [a.id, a.state]));
    expect(state.researcher).toBe("acting");
    expect(state.enricher).toBe("capped");
    expect(state.watcher).toBe("idle");
    expect(h.agents.find((a) => a.id === "researcher")?.line).toContain("salfordphysio");
    const n = Object.fromEntries(h.pipeline.funnel.map((f) => [f.label, f.n]));
    expect(n.Sent).toBe(7);
    expect(n.Positive).toBe(1);
    expect(h.pipeline.reply_rate).toBeNull(); // 7 sends is under the 100-send floor
    expect(h.money.spend_7d_gbp).toBeGreaterThan(0);
  });
});

describe("agent state", () => {
  it("acting beats capped beats idle; capped means the cap was reached", () => {
    expect(agentState({ acting: true, spent: 10, cap: 5 })).toBe("acting");
    expect(agentState({ acting: false, spent: 5, cap: 5 })).toBe("capped");
    expect(agentState({ acting: false, spent: 4.99, cap: 5 })).toBe("idle");
    expect(agentState({ acting: false, spent: 0, cap: 0 })).toBe("idle");
  });
});
