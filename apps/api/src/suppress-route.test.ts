import { isSuppressed } from "@ae/guardrails";
import { K } from "@ae/infra";
import { sha256Hex } from "@ae/nodes";
import { FakeSmartleadApi } from "@ae/ports";
import type { Storage } from "@ae/storage";
import { openSqliteStorage } from "@ae/storage/sqlite";
import { beforeEach, describe, expect, it } from "vitest";
import { createApp } from "./app.ts";

/**
 * v4 Phase 4, Archie's addition 1 (2026-12-02): every suppression write goes through one function that
 * pulls queued Smartlead leads at once. The 5-minute sweep is only a backstop, so nothing here runs it.
 */
let storage: Storage;
let api: FakeSmartleadApi;

async function queueLead(email: string, touch: string, business: string | null = null) {
  const campaign = await api.createCampaign("inbox_a");
  await api.setCampaignStatus(campaign, "START");
  const { lead_id } = await api.addLead(campaign, { email, custom_fields: {} });
  await storage.providerLeads.add({
    provider: "smartlead",
    touch_id: touch,
    campaign_id: campaign,
    lead_id,
    inbox_id: "inbox_a",
    recipient: email,
    recipient_hash: await sha256Hex(email.toLowerCase()),
    recipient_domain: email.split("@")[1] ?? "",
    business_id: business,
    status: "queued",
    synthetic: true,
  });
}

const app = () =>
  createApp({ runtime: "node", storage: () => storage, smartlead: { webhookSecret: null, api } });
const post = (body: unknown) =>
  app().request("/api/suppressions", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });

beforeEach(async () => {
  storage = await openSqliteStorage(":memory:");
  api = new FakeSmartleadApi();
  // External actions allowed, so the pull really reaches (the fake) Smartlead.
  await storage.controls.set(K.global, false, "test");
});

describe("one suppression function, from every surface (addition 1)", () => {
  it("a dashboard suppression of a queued lead pulls it with no sweep run", async () => {
    await queueLead("info@acme.example", "t1");
    await queueLead("info@other.example", "t2");
    const r = await post({ email: "Info@Acme.example", reason: "asked by phone" });
    expect(r.status).toBe(200);
    expect(await r.json()).toMatchObject({ ok: true, pulled: 1 });
    // Pulled in Smartlead itself, before it could send; the other lead is untouched.
    expect(api.calls.some((c) => c.op === "deleteLead")).toBe(true);
    expect(api.flush().map((x) => x.email)).toEqual(["info@other.example"]);
    expect(await storage.providerLeads.queued("smartlead")).toHaveLength(1);
    // Our list (both the v4 list and the legacy table) holds it, and Smartlead's block list too.
    const now = new Date().toISOString();
    expect(await isSuppressed(storage, { email: "info@acme.example" }, now)).toBe(
      "info@acme.example",
    );
    expect(await storage.suppressions.isSuppressed("info@acme.example")).toBe(true);
    expect(api.blocked).toContain("info@acme.example");
  });

  it("a dashboard suppression of a whole domain or a company pulls every queued lead it covers", async () => {
    await queueLead("a@acme.example", "t1");
    await queueLead("b@acme.example", "t2");
    await queueLead("c@third.example", "t3", "gb-ch:01234567");
    expect((await post({ domain: "acme.example", reason: "domain asked" })).status).toBe(200);
    expect((await post({ company_number: "01234567", reason: "company asked" })).status).toBe(200);
    expect(api.flush()).toEqual([]);
    expect(await storage.suppressions.isSuppressed("entity:01234567")).toBe(true);
  });

  it("refuses an empty or malformed suppression", async () => {
    expect((await post({ reason: "nothing" })).status).toBe(400);
    expect((await post({ email: "not-an-email", reason: "x" })).status).toBe(400);
    expect((await post({ company_number: "123", reason: "x" })).status).toBe(400);
  });

  it("on a dry run (kill switch on) it still suppresses, and never calls Smartlead", async () => {
    await storage.controls.set(K.global, true, "test");
    await queueLead("info@acme.example", "t1");
    expect((await post({ email: "info@acme.example", reason: "x" })).status).toBe(200);
    expect(
      api.calls.filter((c) => !["createCampaign", "setCampaignStatus", "addLead"].includes(c.op)),
    ).toEqual([]);
    expect(await storage.suppressions.isSuppressed("info@acme.example")).toBe(true);
    expect(await storage.providerLeads.queued("smartlead")).toHaveLength(0);
  });
});
