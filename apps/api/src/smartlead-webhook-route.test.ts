import { signStandardWebhook } from "@ae/ports";
import type { Storage } from "@ae/storage";
import { describe, expect, it } from "vitest";
import { createApp } from "./app.ts";

/**
 * Review fix 9 (2026-12-14): the Smartlead webhook checks its size limit and its signature BEFORE
 * anything reads the database. The storage here throws on any touch, so a delivery that reaches the
 * database before being verified fails the test.
 */
const SECRET = `whsec_${btoa("0123456789abcdef0123456789abcdef")}`;
let touched = 0;
const tripwire = new Proxy({} as Storage, {
  get() {
    touched++;
    throw new Error("storage touched before the delivery was verified");
  },
});
const app = (secret: string | null) =>
  createApp({
    runtime: "node",
    storage: () => tripwire,
    smartlead: { webhookSecret: secret, api: null },
  } as never);
const post = (a: ReturnType<typeof app>, body: string, headers: Record<string, string> = {}) =>
  a.request("/webhooks/smartlead", {
    method: "POST",
    body,
    headers: { "content-type": "application/json", ...headers },
  });

describe("review fix 9: the Smartlead webhook verifies before any database read", () => {
  it("no secret set: 503, storage untouched", async () => {
    touched = 0;
    expect((await post(app(null), "{}")).status).toBe(503);
    expect(touched).toBe(0);
  });
  it("unsigned, forged and stale deliveries: 400, storage untouched", async () => {
    touched = 0;
    const a = app(SECRET);
    const raw = JSON.stringify({ event_type: "EMAIL_REPLY", to_email: "x@y.example" });
    expect((await post(a, raw)).status).toBe(400);
    const now = String(Math.floor(Date.now() / 1000));
    const forged = await signStandardWebhook(
      `whsec_${btoa("ffffffffffffffffffffffffffffffff")}`,
      "msg_1",
      now,
      raw,
    );
    const h = (sig: string, ts = now) => ({
      "webhook-id": "msg_1",
      "webhook-timestamp": ts,
      "webhook-signature": sig,
    });
    expect((await post(a, raw, h(forged))).status).toBe(400);
    const stale = String(Math.floor(Date.now() / 1000) - 3600);
    const oldSig = await signStandardWebhook(SECRET, "msg_1", stale, raw);
    expect((await post(a, raw, h(oldSig, stale))).status).toBe(400);
    expect(touched).toBe(0);
  });
  it("a body over the limit: 413 before anything is read, by header or by actual size", async () => {
    touched = 0;
    const a = app(SECRET);
    const big = "x".repeat(262_145);
    expect((await post(a, "{}", { "content-length": "999999999" })).status).toBe(413);
    const now = String(Math.floor(Date.now() / 1000));
    const sig = await signStandardWebhook(SECRET, "msg_2", now, big);
    const r = await post(a, big, {
      "webhook-id": "msg_2",
      "webhook-timestamp": now,
      "webhook-signature": sig,
    });
    expect(r.status).toBe(413);
    expect(touched).toBe(0);
  });
  it("a correctly signed delivery is the only thing that reaches storage", async () => {
    touched = 0;
    const raw = JSON.stringify({ event_type: "EMAIL_SENT", to_email: "x@y.example" });
    const now = String(Math.floor(Date.now() / 1000));
    const sig = await signStandardWebhook(SECRET, "msg_3", now, raw);
    const r = await Promise.resolve(
      post(app(SECRET), raw, {
        "webhook-id": "msg_3",
        "webhook-timestamp": now,
        "webhook-signature": sig,
      }),
    ).catch(() => null);
    // The tripwire throws once it is read: proof the signed delivery got past the checks.
    expect(r === null || r.status >= 500).toBe(true);
    expect(touched).toBeGreaterThan(0);
  });
});
