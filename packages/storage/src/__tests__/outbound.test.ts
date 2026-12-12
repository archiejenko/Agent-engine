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

/** Outbound overhaul Phase 2: Market Map cells, mapping runs and cell members. */
describe("market map storage", () => {
  const def = {
    cell_id: "UK:E08000001:plumber",
    market: "UK" as const,
    region_code: "E08000001",
    region_name: "Bolton",
    maps_category: "Plumber",
    sic_codes: ["43220"],
    naics_codes: ["238220"],
  };

  it("passes: redefining a cell keeps its counts; coverage follows the registry count", async () => {
    const s = await openSqliteStorage(":memory:");
    await s.cells.define([def]);
    await s.cells.setRegistry([
      {
        cell_id: def.cell_id,
        registry_count: 200,
        registry_source: "companies_house",
        registry_as_of: "2026-12-05",
      },
    ]);
    await s.cells.applyMeasurement({
      cell_id: def.cell_id,
      treg_rows: 50,
      treg_with_email: 20,
      densities: { no_website: { share: 0.2, n: 50 } },
      ch_match_rate: 0.5,
      corporate_share: 0.5,
      free_mail_share: 0.1,
      sole_trader_share: 0.5,
      offer_fit: { web_build: 10 },
      mapped_at: "2026-12-05T10:00:00Z",
      run_cost_gbp: 0.03,
      source_ids: ["treg_local_business"],
      run_id: "r1",
      synthetic: false,
    });
    await s.cells.define([{ ...def, region_name: "Bolton (renamed)" }]);
    const c = await s.cells.get(def.cell_id);
    expect(c?.region_name).toBe("Bolton (renamed)");
    expect(c?.treg_rows).toBe(50);
    expect(c?.coverage).toBe(0.25);
    expect(c?.cost_gbp).toBeCloseTo(0.03, 9);
    expect(c?.offer_fit).toEqual({ web_build: 10 });
  });

  it("fails: a cell with no registry count has no coverage (never divides by zero)", async () => {
    const s = await openSqliteStorage(":memory:");
    await s.cells.define([def]);
    await s.cells.setRegistry([
      {
        cell_id: def.cell_id,
        registry_count: 0,
        registry_source: "companies_house",
        registry_as_of: "2026-12-05",
      },
    ]);
    expect((await s.cells.get(def.cell_id))?.coverage).toBeNull();
  });

  it("passes: the mapping budget counts settled spend and the cap of jobs in flight, never synthetic runs", async () => {
    const s = await openSqliteStorage(":memory:");
    await s.cells.define([def]);
    const start = (id: string, synthetic = false) =>
      s.cellRuns.start({ run_id: id, cell_id: def.cell_id, max_cost_gbp: 1.5, synthetic });
    await start("done");
    await s.cellRuns.update("done", def.cell_id, { status: "done", cost_gbp: 0.4 });
    await start("flying");
    await s.cellRuns.update("flying", def.cell_id, { status: "polling" });
    await start("refused");
    await s.cellRuns.update("refused", def.cell_id, { status: "over_budget" });
    await start("sim", true);
    await s.cellRuns.update("sim", def.cell_id, { status: "done", cost_gbp: 30 });
    expect(await s.cellRuns.budgetUsed()).toEqual({ spent: 0.4, in_flight: 1.5 });
    // A repeat start of the same run changes nothing (rule 17).
    await start("done");
    expect((await s.cellRuns.get("done", def.cell_id))?.status).toBe("done");
  });

  it("fails: a postcode held under two LADs gets no answer rather than a guess", async () => {
    const s = await openSqliteStorage(":memory:");
    const run = (await s.runs.start({ kind: "t" })).run_id;
    const e = (id: string, lad: string) => ({
      entity_id: id,
      name: `CO ${id} LTD`,
      name_normalised: `co ${id}`,
      postcode: "BL1 1AA",
      lad_code: lad,
      company_status: "active",
      accounts_category: null,
      sic_codes: ["43220"],
      charges_count: null,
      incorporation_date: null,
    });
    await s.entities.upsertMany([e("00000001", "E08000001")], run);
    expect(await s.cells.ladForPostcode("BL1 1AA")).toBe("E08000001");
    await s.entities.upsertMany([e("00000002", "E08000010")], run);
    expect(await s.cells.ladForPostcode("BL1 1AA")).toBeNull();
    expect(await s.cells.ladForPostcode("ZZ9 9ZZ")).toBeNull();
  });
});
