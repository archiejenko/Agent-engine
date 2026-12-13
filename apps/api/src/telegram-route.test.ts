import { K } from "@ae/infra";
import { FakeTelegramApi } from "@ae/ports";
import type { Storage } from "@ae/storage";
import { openSqliteStorage } from "@ae/storage/sqlite";
import { beforeEach, describe, expect, it } from "vitest";
import { createApp } from "./app.ts";
import { isPublicRoute } from "./public-host.ts";

/**
 * Core build Phase 3: POST /webhooks/telegram. The secret header is checked first (401), then the body
 * size (413); everything after that is handleTelegramUpdate's job (tested in packages/infra).
 */

const SECRET = "test_secret-ABC_123";
let storage: Storage;
let api: FakeTelegramApi;
beforeEach(async () => {
  storage = await openSqliteStorage(":memory:");
  api = new FakeTelegramApi();
  await storage.controls.set(K.telegram, true, "test");
});

const app = (secret: string | null = SECRET) =>
  createApp({
    runtime: "node",
    storage: () => storage,
    telegram: { secret, api, chatId: "7", userId: "7", dashboardUrl: null },
  });
const post = (a: ReturnType<typeof createApp>, body: string, header?: string) =>
  a.request("/webhooks/telegram", {
    method: "POST",
    headers: {
      "content-type": "application/json",
      ...(header !== undefined ? { "X-Telegram-Bot-Api-Secret-Token": header } : {}),
    },
    body,
  });
const pause = (id: number) =>
  JSON.stringify({
    update_id: id,
    message: { message_id: 1, from: { id: 7 }, chat: { id: 7, type: "private" }, text: "/pause" },
  });

describe("POST /webhooks/telegram", () => {
  it("is a public path (Telegram can't log in to Access)", () => {
    expect(isPublicRoute("POST", "/webhooks/telegram")).toBe(true);
    expect(isPublicRoute("GET", "/webhooks/telegram")).toBe(false);
  });
  it("refuses a missing or wrong secret header, and does nothing", async () => {
    expect((await post(app(), pause(1))).status).toBe(401);
    expect((await post(app(), pause(2), "wrong")).status).toBe(401);
    expect((await post(app(), pause(3), `${SECRET}x`)).status).toBe(401);
    expect(await storage.telegram.updates.get(1)).toBeNull();
    expect(await storage.controls.get(K.global)).not.toBe(true);
  });
  it("refuses everything while the webhook secret isn't set", async () => {
    expect((await post(app(null), pause(4), "")).status).toBe(401);
    expect(
      (await post(createApp({ runtime: "node", storage: () => storage }), pause(5), SECRET)).status,
    ).toBe(401);
  });
  it("refuses a body over 64 KB", async () => {
    const big = JSON.stringify({ update_id: 6, pad: "x".repeat(70_000) });
    expect((await post(app(), big, SECRET)).status).toBe(413);
    expect(await storage.telegram.updates.get(6)).toBeNull();
  });
  it("with the right secret, handles the update and answers 200 (even for nonsense)", async () => {
    expect((await post(app(), pause(7), SECRET)).status).toBe(200);
    expect(await storage.controls.get(K.global)).toBe(true);
    expect((await storage.telegram.updates.get(7))?.outcome).toBe("command:pause");
    expect((await post(app(), "not json", SECRET)).status).toBe(200);
    // A repeat is recorded once and does nothing the second time.
    expect((await post(app(), pause(7), SECRET)).status).toBe(200);
    expect(api.sent.length).toBe(1);
  });
});
