import { ERASURE_HASH_KEY, KeyRing, useErasureHash } from "@ae/infra";
import { FakeKeyStore } from "@ae/ports";
import type { Storage } from "@ae/storage";
import { openSqliteStorage } from "@ae/storage/sqlite";
import { beforeEach, describe, expect, it } from "vitest";
import { createApp } from "./app.ts";
import { goLiveView } from "./golive.ts";

/**
 * Controls → Privacy requests (Archie, 2026-12-22). The routes take the email or name in the body (never a
 * URL), refuse without ERASURE_HASH_KEY, and an open request's due date shows on the Hub's go-live list.
 */
let storage: Storage;
const app = () => createApp({ runtime: "node", storage: () => storage });
const post = (path: string, body: unknown) =>
  app().request(path, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
const JANE = "jane@acme.example";
const open = {
  email: JANE,
  received_at: "2027-01-09",
  channel: "reply",
  identity_check: "asked from the same address",
};

beforeEach(async () => {
  storage = await openSqliteStorage(":memory:");
  const ring = new KeyRing(new FakeKeyStore(), storage);
  await ring.set(ERASURE_HASH_KEY, "route-test-key-0123456789abcdef", "test");
  useErasureHash(storage, ring);
});

describe("privacy request routes", () => {
  it("find is read-only and says what it needs; open records hashes only and opens one decision", async () => {
    expect((await post("/api/erasure/find", {})).status).toBe(400);
    const f = await post("/api/erasure/find", { email: JANE });
    expect(f.status).toBe(200);
    expect(await storage.erasure.requests.list()).toEqual([]);
    const r = await post("/api/erasure", open);
    expect(r.status).toBe(200);
    const { request_id } = (await r.json()) as { request_id: string };
    const list = await (await app().request("/api/erasure")).text();
    expect(list).toContain(request_id);
    expect(list.toLowerCase()).not.toContain("jane");
    expect(
      (await storage.decisions.list({ status: "open", limit: 10 })).map((d) => d.type),
    ).toEqual(["erasure"]);
    // Erase before approval is refused.
    const run = await post(`/api/erasure/${request_id}/run`, { email: JANE });
    expect(run.status).toBe(400);
    expect(((await run.json()) as { error: string }).error).toMatch(/isn't approved/);
  });

  it("refuses to open a request without ERASURE_HASH_KEY", async () => {
    storage.erasureHash.use(async () => null);
    const r = await post("/api/erasure", open);
    expect(r.status).toBe(400);
    expect(((await r.json()) as { error: string }).error).toMatch(/ERASURE_HASH_KEY/);
  });

  it("an open request shows on the Hub's go-live list with its due date until it's done", async () => {
    await post("/api/erasure", open);
    const g = await goLiveView({
      storage,
      now: new Date("2027-01-20T12:00:00Z"),
      blockers: { leads_held: 0, items: [] } as never,
      vars: () => "",
      keys: async () => [],
    });
    expect(g.privacy).toEqual([
      expect.objectContaining({
        due_at: "2027-02-09T00:00:00.000Z",
        status: "open",
        days_left: 20,
      }),
    ]);
  });
});
