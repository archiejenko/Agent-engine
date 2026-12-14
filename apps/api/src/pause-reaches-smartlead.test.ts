import { FakeSmartleadApi, FakeTelegramApi } from "@ae/ports";
import type { Storage } from "@ae/storage";
import { openSqliteStorage } from "@ae/storage/sqlite";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createApp } from "./app.ts";

/**
 * Archie (2026-12-14, after review fix 4): the global kill switch, /pause from Telegram, and his
 * dashboard pause each pause EVERY active Smartlead campaign through the API, with the status read back.
 * Driven through the real routes, against a fake Smartlead that records every call.
 */
const CHAT = "5550001";
const SECRET = "s".repeat(32);

/** Counts every status read (the read-back), on top of the fake's own call log. */
class CountingSmartlead extends FakeSmartleadApi {
  reads: string[] = [];
  override async campaignState(id: string) {
    this.reads.push(id);
    return super.campaignState(id);
  }
}

let storage: Storage;
let api: CountingSmartlead;
let tg: FakeTelegramApi;
let live: string[];
let idle: string;

beforeEach(async () => {
  storage = await openSqliteStorage(":memory:");
  api = new CountingSmartlead();
  tg = new FakeTelegramApi();
  await storage.controls.set("kill:global", false, "test");
  await storage.controls.set("telegram:enabled", true, "test");
  const at = new Date().toISOString();
  const add = async (status: "active" | "paused") => {
    const id = await api.createCampaign(`c-${status}`);
    if (status === "active") await api.setCampaignStatus(id, "START");
    else await api.setCampaignStatus(id, "PAUSED");
    await storage.providerCampaigns.create({
      campaign_id: id,
      provider: "smartlead",
      inbox_id: `inbox_${id}`,
      engine_status: status,
      observed_status: status === "active" ? "ACTIVE" : "PAUSED",
      reason: "test",
      synthetic: false,
      at,
    });
    return id;
  };
  live = [await add("active"), await add("active")];
  idle = await add("paused");
  api.calls = [];
  api.reads = [];
});
afterEach(async () => {
  await storage.close();
});

const app = () =>
  createApp({
    runtime: "node",
    storage: () => storage,
    smartlead: { webhookSecret: null, api },
    telegram: {
      secret: SECRET,
      api: tg,
      chatId: CHAT,
      userId: CHAT,
      dashboardUrl: "https://engine.example",
    },
  } as never);

/** Every active campaign got a PAUSED call, then a status read, and both sides now say paused. */
async function expectAllPausedAndReadBack() {
  for (const id of live) {
    const pauseAt = api.calls.findIndex(
      (c) =>
        c.op === "setCampaignStatus" &&
        (c.args as { id: string; status: string }).id === id &&
        (c.args as { status: string }).status === "PAUSED",
    );
    expect(pauseAt, `PAUSED sent for ${id}`).toBeGreaterThanOrEqual(0);
    expect(api.reads, `status read back for ${id}`).toContain(id);
    expect(api.campaigns.get(id)?.status).toBe("PAUSED");
    const row = await storage.providerCampaigns.get(id);
    expect(row?.engine_status).toBe("paused");
    expect(row?.observed_status).toBe("PAUSED"); // what Smartlead reported on the read-back
  }
  // A campaign that wasn't sending is left alone (no call needed).
  expect(api.calls.some((c) => (c.args as { id?: string }).id === idle)).toBe(false);
  // Confirmed: no "pause unconfirmed" incident.
  const incidents = await storage.tickets.list({ type: "incident", includeSynthetic: true });
  expect(incidents.filter((t) => /pause_unconfirmed/.test(t.finding_key ?? ""))).toEqual([]);
}

const post = (path: string, body: unknown, headers: Record<string, string> = {}) =>
  app().request(path, {
    method: "POST",
    body: JSON.stringify(body),
    headers: { "content-type": "application/json", ...headers },
  });

describe("every pause by Archie reaches every active Smartlead campaign, read back", () => {
  it("the global kill switch (dashboard)", async () => {
    const r = await post("/api/controls/kill", { scope: "global", on: true });
    expect(r.status).toBe(200);
    const body = (await r.json()) as {
      smartlead: { campaign_id: string; confirmed: boolean; smartlead_status: string }[];
    };
    expect(body.smartlead.map((x) => x.campaign_id).sort()).toEqual([...live].sort());
    for (const x of body.smartlead)
      expect(x).toMatchObject({ confirmed: true, smartlead_status: "PAUSED" });
    await expectAllPausedAndReadBack();
  });

  it("the dashboard queue pause", async () => {
    const r = await post("/api/controls/queue", { paused: true });
    expect(r.status).toBe(200);
    const body = (await r.json()) as { smartlead: { confirmed: boolean }[] };
    expect(body.smartlead).toHaveLength(live.length);
    expect(body.smartlead.every((x) => x.confirmed)).toBe(true);
    await expectAllPausedAndReadBack();
  });

  it("/pause from Telegram", async () => {
    const r = await post(
      "/webhooks/telegram",
      {
        update_id: 1,
        message: {
          message_id: 1,
          from: { id: Number(CHAT) },
          chat: { id: Number(CHAT), type: "private" },
          text: "/pause",
        },
      },
      { "x-telegram-bot-api-secret-token": SECRET },
    );
    expect(r.status).toBe(200);
    expect(await storage.controls.get<boolean>("kill:global")).toBe(true);
    await expectAllPausedAndReadBack();
  });

  it("an unconfirmed pause is an urgent incident stating Smartlead's own status", async () => {
    // Smartlead ignores the pause for one campaign.
    const real = api.setCampaignStatus.bind(api);
    api.setCampaignStatus = async (id, status) => {
      if (id === live[0] && status === "PAUSED") return;
      return real(id, status);
    };
    const r = await post("/api/controls/kill", { scope: "global", on: true });
    const body = (await r.json()) as {
      smartlead: { campaign_id: string; confirmed: boolean; smartlead_status: string }[];
    };
    expect(body.smartlead.find((x) => x.campaign_id === live[0])).toMatchObject({
      confirmed: false,
      smartlead_status: "ACTIVE",
    });
    const incidents = await storage.tickets.list({ type: "incident", includeSynthetic: true });
    const inc = incidents.find((t) => t.finding_key === `smartlead_pause_unconfirmed:${live[0]}`);
    expect(inc?.priority).toBe("urgent");
  });
});
