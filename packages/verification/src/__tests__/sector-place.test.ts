import { naics2022, sic2007 } from "@ae/contracts";
import { openSqliteStorage } from "@ae/storage/sqlite";
import { describe, expect, it } from "vitest";
import {
  backfillSectorPlace,
  classifyBusiness,
  compareWithM0,
  type UsInputSource,
} from "../sector-place.ts";

const entity = (id: string, sic: string[], lad: string | null) => ({
  entity_id: id,
  name: `Co ${id}`,
  name_normalised: `co ${id}`,
  postcode: null,
  lad_code: lad,
  company_status: "active",
  accounts_category: null,
  sic_codes: sic,
  charges_count: null,
  incorporation_date: null,
});

const usBusiness = (id: string) => ({
  business_id: `us-fl:${id}`,
  name: `US ${id}`,
  name_normalised: `us ${id.toLowerCase()}`,
  market: "US" as const,
  region: "FL" as const,
  status: "active",
  company_type: null,
  industry_code: null,
  size_band: null,
  primary_domain: null,
  merged_into: null,
  source_run_id: null,
});

async function world(n: number) {
  const s = await openSqliteStorage(":memory:");
  const run = await s.runs.start({ kind: "universe" });
  const sics = [["86230"], ["43220"], ["62012"], ["56101"], ["69202", "86230"]];
  const lads = ["E08000003", "E08000007", null, "E06000001"];
  await s.entities.upsertMany(
    Array.from({ length: n }, (_, i) =>
      entity(
        String(i + 1).padStart(8, "0"),
        sics[i % sics.length] ?? [],
        lads[i % lads.length] ?? null,
      ),
    ),
    run.run_id,
  );
  await s.vault.backfill.businessesFromEntities(new Date().toISOString(), { industries: [] });
  return s;
}

// US fixtures: what v4 Phase 6's sources will provide (NPPES, SAM.gov, websites), here by hand.
const US_FIXTURES: Record<
  string,
  { codes: ReturnType<typeof naics2022>[]; zip: string | null; lane: "open" | "paid_own_use" }
> = {
  "us-fl:DENT1": { codes: [naics2022("621210")], zip: "33101", lane: "open" },
  "us-fl:CAFE1": {
    codes: [naics2022("722511"), naics2022("722515")],
    zip: "32801-0001",
    lane: "open",
  },
  "us-fl:REST1": { codes: [naics2022("722511")], zip: "33199", lane: "open" },
  "us-fl:PAID1": { codes: [naics2022("541211")], zip: "34102", lane: "paid_own_use" },
};
const fixtureSource: UsInputSource = async (ids) =>
  new Map(ids.filter((id) => US_FIXTURES[id]).map((id) => [id, US_FIXTURES[id] as never]));

describe("classifying one business", () => {
  it("UK: first matching SIC 2007 code; the LAD's borough; open lane", () => {
    expect(
      classifyBusiness(
        {
          business_id: "gb-ch:A",
          market: "UK",
          sic_codes: ["69202", "86230"],
          lad_code: "E08000003",
        },
        undefined,
      ),
    ).toEqual({
      business_id: "gb-ch:A",
      sector: "accountants",
      sector_source: "sic:2007:69202",
      sector_lane: "open",
      sector_map_version: 2,
      place: "Manchester",
      place_kind: "borough",
      place_code: "E08000003",
      place_source: "lad:E08000003",
      approximate: false,
    });
  });

  it("US: NAICS 2022 with its version; the county (5-digit FIPS) via the ZIP's ZCTA", () => {
    const r = classifyBusiness(
      { business_id: "us-fl:DENT1", market: "US", sic_codes: [], lad_code: null },
      { codes: [naics2022("621210")], zip: "33101", lane: "open" },
    );
    expect(r).toMatchObject({
      sector: "dental",
      sector_source: "naics:2022:621210",
      place: "Miami-Dade County",
      place_code: "12086",
      place_source: "zcta:33101",
      approximate: false,
    });
  });

  it("US with nothing connected yet: unclassified, no place (never guessed)", () => {
    expect(
      classifyBusiness(
        { business_id: "us-fl:X", market: "US", sic_codes: [], lad_code: null },
        undefined,
      ),
    ).toMatchObject({ sector: "unclassified", sector_source: null, place: null, place_code: null });
  });

  it("every code carries its system and version, so codes from any source are unambiguous", () => {
    expect(
      classifyBusiness(
        { business_id: "us-fl:Y", market: "US", sic_codes: [], lad_code: null },
        { codes: [sic2007("86230")], zip: null, lane: "open" },
      ).sector,
    ).toBe("dental");
    // The code says it's SIC 2007, so it matches the SIC list; a bare number would be ambiguous, so
    // the contract never accepts one.
  });

  it("a sector from paid_own_use facts carries that lane", () => {
    expect(
      classifyBusiness(
        { business_id: "us-fl:PAID1", market: "US", sic_codes: [], lad_code: null },
        { codes: [naics2022("541211")], zip: "34102", lane: "paid_own_use" },
      ).sector_lane,
    ).toBe("paid_own_use");
  });
});

describe("the backfill, both markets", () => {
  it("dry run writes nothing; a stopped run resumes; a second run does nothing", async () => {
    const s = await world(23);
    await s.vault.businesses.putMany(Object.keys(US_FIXTURES).map((id) => usBusiness(id.slice(6))));
    const dry = await backfillSectorPlace(s, { batch: 5, dry: true, usInputs: fixtureSource });
    expect(dry.processed).toBe(27);
    expect(dry.coverage.with_sector).toBe(0);

    const stopped = await backfillSectorPlace(s, {
      batch: 5,
      maxBatches: 2,
      usInputs: fixtureSource,
    });
    expect(stopped.processed).toBe(10);

    const resumed = await backfillSectorPlace(s, { batch: 5, usInputs: fixtureSource });
    expect(resumed.processed).toBe(17);
    expect(resumed.coverage.with_sector).toBe(27);

    const again = await backfillSectorPlace(s, { batch: 5, usInputs: fixtureSource });
    expect(again.processed).toBe(0);

    const uk = await backfillSectorPlace(s, { market: "UK" });
    expect(uk.coverage).toMatchObject({
      total: 23,
      with_sector: 23,
      unclassified: 0,
      with_place: 12,
    });
    expect(uk.coverage.by_sector).toEqual({ accountants: 4, dental: 5, other: 9, plumbing: 5 });

    const us = (await backfillSectorPlace(s, { market: "US" })).coverage;
    expect(us).toMatchObject({ total: 4, with_sector: 4, unclassified: 0, with_place: 3 });
    expect(us.by_sector).toEqual({ accountants: 1, cafes: 1, dental: 1, other: 1 });
    expect(await s.sectorPlace.get("us-fl:CAFE1")).toMatchObject({
      sector: "cafes",
      sector_source: "naics:2022:722515",
      place_code: "12095",
    });
    expect(await s.sectorPlace.get("us-fl:REST1")).toMatchObject({
      sector: "other",
      place: null,
      place_source: "zip-without-zcta:33199",
    });
    expect((await s.sectorPlace.get("us-fl:PAID1"))?.sector_lane).toBe("paid_own_use");
  });

  it("without US sources, US businesses are unclassified and placeless", async () => {
    const s = await world(3);
    await s.vault.businesses.putMany([usBusiness("NOSRC")]);
    const r = await backfillSectorPlace(s, { market: "US" });
    expect(r.coverage).toMatchObject({ total: 1, unclassified: 1, with_place: 0 });
  });
});

describe("dry-run comparison with M0 (read only)", () => {
  it("counts changes by reason: no SIC → unclassified; dormant 99999 unchanged; nothing else", async () => {
    const s = await openSqliteStorage(":memory:");
    const run = await s.runs.start({ kind: "universe" });
    await s.entities.upsertMany(
      [
        entity("00000001", ["86230"], "E08000003"),
        entity("00000002", [], "E08000003"),
        entity("00000003", [], null),
        entity("00000004", ["99999"], "E08000007"),
        entity("00000005", ["62012", "43210"], "E06000001"),
      ],
      run.run_id,
    );
    const c = await compareWithM0(s, { batch: 2 });
    expect(c).toEqual({
      companies: 5,
      sector_changed: 2,
      place_changed: 0,
      by_reason: { no_sic_now_unclassified: 2, other: 0 },
      dormant_99999: { total: 1, changed: 0 },
      examples: [],
    });
    // Nothing was written: no business rows, no sector anywhere.
    expect((await s.sectorPlace.coverage()).total).toBe(0);
  });
});
