import { FakeSmartleadApi } from "@ae/ports";
import type { Storage } from "@ae/storage";
import { openSqliteStorage } from "@ae/storage/sqlite";
import { beforeEach, describe, expect, it } from "vitest";
import { createApp } from "./app.ts";

/** v4 Phase 4, Archie's addition 5 (2026-12-02): Controls → Inboxes, linking our inboxes to Smartlead. */
let storage: Storage;
let api: FakeSmartleadApi | null;

const app = () =>
  createApp({ runtime: "node", storage: () => storage, smartlead: { webhookSecret: null, api } });
const req = (method: string, path: string, body?: unknown) =>
  app().request(path, {
    method,
    headers: { "content-type": "application/json" },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });

beforeEach(async () => {
  storage = await openSqliteStorage(":memory:");
  api = new FakeSmartleadApi([
    { id: "11", from_email: "archie@mail-a.example", message_per_day: 25, daily_sent_count: 3 },
    { id: "12", from_email: "other@mail-a.example", message_per_day: 50, daily_sent_count: 0 },
  ]);
});

const warm = new Date(Date.now() - 40 * 86_400_000).toISOString().slice(0, 10);

describe("Controls → Inboxes (addition 5)", () => {
  it("adds an inbox, lists Smartlead's accounts (ids, addresses, limits only) and links it; audited", async () => {
    const add = await req("POST", "/api/inboxes", {
      address: "Archie@Mail-A.example",
      market: "UK",
      warmup_started_at: warm,
    });
    expect(add.status).toBe(200);
    const before = await storage.auditLog.count();
    const accounts = (await (await req("GET", "/api/inboxes/smartlead-accounts")).json()) as {
      accounts: Record<string, unknown>[];
    };
    expect(accounts.accounts.map((a) => Object.keys(a).sort())).toEqual([
      ["daily_sent_count", "from_email", "id", "message_per_day"],
      ["daily_sent_count", "from_email", "id", "message_per_day"],
    ]);
    const link = await req(
      "POST",
      `/api/inboxes/${encodeURIComponent("archie@mail-a.example")}/link`,
      {
        account_id: "11",
      },
    );
    expect(link.status).toBe(200);
    expect(await storage.auditLog.count()).toBe(before + 1);
    const list = (await (await req("GET", "/api/inboxes")).json()) as {
      inboxes: {
        inbox_id: string;
        account_id: string;
        effective_daily_limit: number;
        smartlead_daily_limit: number;
      }[];
    };
    const i = list.inboxes[0];
    expect(i).toMatchObject({
      inbox_id: "archie@mail-a.example",
      account_id: "11",
      smartlead_daily_limit: 25,
    });
    // Ours after 40 days of warm-up is 40/day (cap); Smartlead's is 25: the lower one wins.
    expect(i?.effective_daily_limit).toBe(25);
  });
  it("an unlinked inbox's effective limit is 0 (it sends nothing)", async () => {
    await req("POST", "/api/inboxes", {
      address: "archie@mail-a.example",
      warmup_started_at: warm,
    });
    const list = (await (await req("GET", "/api/inboxes")).json()) as {
      inboxes: { effective_daily_limit: number }[];
    };
    expect(list.inboxes[0]?.effective_daily_limit).toBe(0);
  });
  it("refuses a link to an account with a different address, or one already linked elsewhere", async () => {
    await req("POST", "/api/inboxes", {
      address: "archie@mail-a.example",
      warmup_started_at: warm,
    });
    await req("POST", "/api/inboxes", { address: "other@mail-a.example", warmup_started_at: warm });
    const wrong = await req("POST", "/api/inboxes/archie%40mail-a.example/link", {
      account_id: "12",
    });
    expect(wrong.status).toBe(409);
    expect(((await wrong.json()) as { error: string }).error).toBe("address_mismatch");
    // Account 11 linked to archie@; "other@" can't take it even if Smartlead's address were changed.
    await req("POST", "/api/inboxes/archie%40mail-a.example/link", { account_id: "11" });
    (api as FakeSmartleadApi).accountsList[0] = {
      id: "11",
      from_email: "other@mail-a.example",
      message_per_day: 25,
      daily_sent_count: 0,
    };
    const twice = await req("POST", "/api/inboxes/other%40mail-a.example/link", {
      account_id: "11",
    });
    expect(twice.status).toBe(409);
    expect(((await twice.json()) as { error: string }).error).toBe("account_already_linked");
  });
  it("without a Smartlead key, the page says so and nothing can be linked", async () => {
    api = null;
    await req("POST", "/api/inboxes", {
      address: "archie@mail-a.example",
      warmup_started_at: warm,
    });
    expect(await (await req("GET", "/api/inboxes/smartlead-accounts")).json()).toMatchObject({
      error: "smartlead_key_not_set",
    });
    expect(
      (await req("POST", "/api/inboxes/archie%40mail-a.example/link", { account_id: "11" })).status,
    ).toBe(409);
  });
  it("refuses a malformed inbox", async () => {
    expect(
      (await req("POST", "/api/inboxes", { address: "nope", warmup_started_at: warm })).status,
    ).toBe(400);
    expect(
      (await req("POST", "/api/inboxes", { address: "a@b.example", warmup_started_at: "soon" }))
        .status,
    ).toBe(400);
  });
});
