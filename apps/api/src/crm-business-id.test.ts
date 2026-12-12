import { openSqliteStorage } from "@ae/storage/sqlite";
import { describe, expect, it } from "vitest";
import { createApp } from "./app.ts";

/**
 * Outbound overhaul Phase 1: the CRM is keyed on `business_id`, so a business with no Companies House
 * number (a US business found by a Maps scrape) has a CRM row and a company page. Old links by
 * CH number keep working.
 */
async function world() {
  const storage = await openSqliteStorage(":memory:");
  await storage.vault.businesses.putMany([
    {
      business_id: "us-fl:L21000123456",
      name: "Gulf Coast Plumbing LLC",
      name_normalised: "gulf coast plumbing",
      market: "US",
      region: "FL",
      status: "active",
      company_type: "llc",
      industry_code: null,
      size_band: null,
      primary_domain: "gulfcoastplumbing.example",
      merged_into: null,
      source_run_id: null,
    },
  ]);
  await storage.vault.origins.addMany([
    {
      business_id: "us-fl:L21000123456",
      origin: "local",
      source_id: "treg_local_business",
      first_seen_at: "2026-12-05T10:00:00.000Z",
      run_id: null,
      synthetic: false,
    },
  ]);
  // A UK company with legacy activity (a suppression keyed on the old entity id).
  await storage.suppressions.add("entity:01234567", "opt-out");
  return { storage, app: createApp({ runtime: "node", storage: () => storage }) };
}

describe("CRM keyed on business_id", () => {
  it("passes: a mapped US business is listed at stage mapped with its market and origin", async () => {
    const { app } = await world();
    const res = await app.request("/api/crm");
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      rows: { business_id: string; market: string; stage: string; origins: string }[];
    };
    const us = body.rows.find((r) => r.business_id === "us-fl:L21000123456");
    expect(us).toMatchObject({ market: "US", stage: "mapped", origins: "local" });
    const page = await app.request(`/api/crm/${encodeURIComponent("us-fl:L21000123456")}`);
    expect(page.status).toBe(200);
  });

  it("passes: old CH-number links and gb-ch ids both open the UK company", async () => {
    const { app } = await world();
    const a = await app.request("/api/crm/01234567");
    const b = await app.request(`/api/crm/${encodeURIComponent("gb-ch:01234567")}`);
    expect(a.status).toBe(200);
    expect(b.status).toBe(200);
    expect(await a.json()).toEqual(await b.json());
  });

  it("fails: a malformed id is refused with 400", async () => {
    const { app } = await world();
    const res = await app.request("/api/crm/not%20an%20id");
    expect(res.status).toBe(400);
    expect(await res.json()).toMatchObject({ error: "bad_business_id" });
  });
});
