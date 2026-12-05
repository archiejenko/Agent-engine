import { describe, expect, it } from "vitest";
import type { SqlDriver } from "../driver.ts";
import { openSqliteStorage } from "../sqlite.ts";

/** Outbound overhaul Phase 1: the lead-burn ledger's storage rules and the business origins table. */
describe("outbound storage", () => {
  it("allocation_events is append-only", async () => {
    const s = await openSqliteStorage(":memory:");
    const db = (s as unknown as { db: SqlDriver }).db;
    await db.run(
      "INSERT INTO allocation_events (event_id, opportunity_id, business_id, from_state, to_state, reason, actor, approval_id, at) VALUES ('e1', 'o1', 'gb-ch:01234567', NULL, 'approved', 'plan approved', 'owner', 'a1', '2026-12-05T10:00:00.000Z')",
    );
    await expect(db.run("UPDATE allocation_events SET to_state = 'sent'")).rejects.toThrow(
      /append-only/,
    );
    await expect(db.run("DELETE FROM allocation_events")).rejects.toThrow(/append-only/);
  });

  it("fails: a campaign allocation with an empty approval id, or an unknown origin", async () => {
    const s = await openSqliteStorage(":memory:");
    const db = (s as unknown as { db: SqlDriver }).db;
    const ins = (approval: string, origin: string) =>
      db.run(
        "INSERT INTO campaign_allocations (opportunity_id, version, business_id, origin, state, approval_id, approved_at, updated_at) VALUES ('o1', 1, 'gb-ch:01234567', ?, 'approved', ?, 'x', 'x')",
        [origin, approval],
      );
    await expect(ins("", "icp")).rejects.toThrow(/CHECK/);
    await expect(ins("a1", "open")).rejects.toThrow(/CHECK/);
  });

  it("business origins: one row per origin, a repeat is ignored; an unknown business is refused", async () => {
    const s = await openSqliteStorage(":memory:");
    await s.vault.businesses.putMany([
      {
        business_id: "us-fl:L21000123456",
        name: "Gulf Coast Plumbing LLC",
        name_normalised: "gulf coast plumbing",
        market: "US",
        region: "FL",
        status: null,
        company_type: null,
        industry_code: null,
        size_band: null,
        primary_domain: null,
        merged_into: null,
        source_run_id: null,
      },
    ]);
    const row = {
      business_id: "us-fl:L21000123456",
      origin: "local" as const,
      source_id: "treg_local_business",
      first_seen_at: "2026-12-05T10:00:00.000Z",
      run_id: null,
      synthetic: false,
    };
    await s.vault.origins.addMany([row]);
    await s.vault.origins.addMany([{ ...row, first_seen_at: "2026-12-06T10:00:00.000Z" }]);
    await s.vault.origins.addMany([{ ...row, origin: "icp", source_id: "gemini_grounding" }]);
    const got = await s.vault.origins.forBusiness("us-fl:L21000123456");
    expect(got.map((o) => o.origin).sort()).toEqual(["icp", "local"]);
    expect(got.find((o) => o.origin === "local")?.first_seen_at).toBe("2026-12-05T10:00:00.000Z");
    await expect(s.vault.origins.addMany([{ ...row, business_id: "us-fl:NOPE1" }])).rejects.toThrow(
      /FOREIGN KEY/,
    );
  });
});
