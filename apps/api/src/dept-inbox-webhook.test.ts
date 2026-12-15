import { signStandardWebhook } from "@ae/ports";
import { openSqliteStorage } from "@ae/storage/sqlite";
import { describe, expect, it } from "vitest";
import { createApp } from "./app.ts";

/**
 * Departments plan PR 2 (gate 1): a signed Smartlead reply becomes ONE event in the outbound inbox and
 * wakes it; a repeated delivery adds nothing but still wakes it. Other event types record no event.
 */
const SECRET = `whsec_${btoa("0123456789abcdef0123456789abcdef")}`;

async function deliver(a: ReturnType<typeof createApp>, id: string, body: Record<string, unknown>) {
  const raw = JSON.stringify(body);
  const ts = String(Math.floor(Date.now() / 1000));
  return a.request("/webhooks/smartlead", {
    method: "POST",
    body: raw,
    headers: {
      "content-type": "application/json",
      "webhook-id": id,
      "webhook-timestamp": ts,
      "webhook-signature": await signStandardWebhook(SECRET, id, ts, raw),
    },
  });
}

describe("Smartlead reply → outbound inbox event", () => {
  it("records one event per delivery id and wakes the outbound inbox", async () => {
    const storage = await openSqliteStorage(":memory:");
    const woken: string[] = [];
    const a = createApp({
      runtime: "node",
      storage: () => storage,
      smartlead: { webhookSecret: SECRET, api: null },
      wakeDepartment: async (_e: unknown, d: string) => void woken.push(d),
    } as never);
    const reply = {
      event_type: "EMAIL_REPLY",
      to_email: "owner@business.example",
      subject: "Re: your website",
      preview_text: "How much would it cost?",
    };
    expect((await deliver(a, "msg_r1", reply)).status).toBe(200);
    expect((await deliver(a, "msg_r1", reply)).status).toBe(200);
    expect(
      (await deliver(a, "msg_s1", { event_type: "EMAIL_SENT", to_email: "a@b.example" })).status,
    ).toBe(200);

    const events = await storage.deptEvents.list("outbound");
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({
      source: "smartlead",
      source_id: "msg_r1",
      kind: "reply_received",
      untrusted: true,
      status: "pending",
    });
    // A pointer to the stored payload, never a copy of the reply.
    expect(JSON.stringify(events[0]?.payload)).not.toContain("owner@");
    expect(woken).toEqual(["outbound", "outbound"]);
  });
});
