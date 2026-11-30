import { openSqliteStorage } from "@ae/storage/sqlite";
import { describe, expect, it } from "vitest";
import { backfillSectorPlace, classifySectorPlace } from "../sector-place.ts";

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
  return s;
}

describe("sector and place", () => {
  it("classifies by first matching code and never guesses a place", () => {
    expect(
      classifySectorPlace([
        { entity_id: "a", sic_codes: ["69202", "86230"], lad_code: "E08000003" },
        { entity_id: "b", sic_codes: ["56101"], lad_code: null },
        { entity_id: "c", sic_codes: ["43220"], lad_code: "E06000001" },
      ]).map((r) => [r.sector, r.place, r.place_kind]),
    ).toEqual([
      ["accountants", "Manchester", "borough"],
      ["other", null, null],
      ["plumbing", null, null],
    ]);
  });

  it("backfill: dry run writes nothing; a stopped run resumes; a second run does nothing", async () => {
    const s = await world(23);
    const dry = await backfillSectorPlace(s, { batch: 5, dry: true });
    expect(dry.processed).toBe(23);
    expect(dry.coverage.with_sector).toBe(0);

    const stopped = await backfillSectorPlace(s, { batch: 5, maxBatches: 2 });
    expect(stopped.processed).toBe(10);
    expect(stopped.coverage.with_sector).toBe(10);

    const resumed = await backfillSectorPlace(s, { batch: 5 });
    expect(resumed.processed).toBe(13);
    expect(resumed.coverage.with_sector).toBe(23); // 100%, "other" included

    const again = await backfillSectorPlace(s, { batch: 5 });
    expect(again.processed).toBe(0);
    expect(again.coverage).toEqual(resumed.coverage);
    // Places: only the GM boroughs are named; the others stay null rather than guessed.
    expect(again.coverage.with_place).toBe(12);
    expect(again.coverage.by_sector).toEqual({
      accountants: 4,
      dental: 5,
      other: 9,
      plumbing: 5,
    });
  });
});
