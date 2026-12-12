/**
 * Country-aware sector and place (brain/build-reports/os-country-aware-plan.md, approved 2026-12-01).
 *
 * 1. UK parity: every Companies House company gets exactly the sector and place M0 gave it. M0's rule
 *    is written out here independently (the approved SIC table, first match wins; the borough from
 *    the universe's own LAD names), not taken from the code under test.
 * 2. The lane rule: x402 and the human report never read sector or place.
 * 3. The Census fixtures: committed, hashed, and the generated config points at them. No network.
 */
import { createHash } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { gunzipSync } from "node:zlib";
import { buildSyntheticWorld, fakeModel } from "@ae/agent-runner";
import { loadNaics2022, loadUniverseConfig, loadUsPlaces } from "@ae/config";
import { openSqliteStorage } from "@ae/storage/sqlite";
import { describe, expect, it } from "vitest";
import { useFixedClock } from "./fixed-clock.ts";

useFixedClock();

const ROOT = join(import.meta.dirname, "..");

/** M0's approved UK map (2026-11-30), as it was: 5-digit SIC → sector, first match wins. */
const M0_SIC: Record<string, string> = {
  "86230": "dental",
  "16230": "joinery",
  "43320": "joinery",
  "43220": "plumbing",
  "43210": "electrical",
  "56102": "cafes",
  "69201": "accountants",
  "69202": "accountants",
  "69203": "accountants",
};

describe("UK parity with M0 (must pass before the gate)", () => {
  it("every company: same sector and same place as M0", async () => {
    const storage = await openSqliteStorage(":memory:");
    await buildSyntheticWorld(storage, fakeModel(), { count: 2000, seed: 7 });
    const lads = loadUniverseConfig().region.lad_names as Record<string, string>;
    const entities = await storage.driver.all<{
      entity_id: string;
      sic_codes: string;
      lad_code: string | null;
    }>("SELECT entity_id, sic_codes, lad_code FROM entities ORDER BY entity_id");
    expect(entities.length).toBeGreaterThan(1000);
    const mismatches: string[] = [];
    let noSic = 0;
    for (const e of entities) {
      const sic = JSON.parse(e.sic_codes) as string[];
      if (!sic.length) noSic++;
      // M0 said "other" for a company with no SIC codes; it's now "unclassified" (decision C4).
      const sector = sic.length
        ? (sic.map((c) => M0_SIC[c]).find(Boolean) ?? "other")
        : "unclassified";
      const place = (e.lad_code && lads[e.lad_code]) || null;
      const got = await storage.sectorPlace.get(`gb-ch:${e.entity_id.toUpperCase()}`);
      if (!got || got.sector !== sector || got.place !== place)
        mismatches.push(
          `${e.entity_id}: want ${sector}/${place}, got ${got?.sector}/${got?.place}`,
        );
      else if (got.sector_lane !== "open" || (got.place && got.place_kind !== "borough"))
        mismatches.push(`${e.entity_id}: lane ${got.sector_lane}, kind ${got.place_kind}`);
    }
    expect(mismatches.slice(0, 10)).toEqual([]);
    // The synthetic Companies House file gives every company a SIC code, so no answer changed at all.
    expect(noSic).toBe(0);
  }, 240_000);
});

describe("the lane rule", () => {
  it("x402 and the human report never read sector or place", () => {
    const files = [
      "apps/api/src/x402-route.ts",
      ...readdirSync(join(ROOT, "packages/products/src"))
        .filter((f) => f.endsWith(".ts") && !f.endsWith(".test.ts"))
        .map((f) => `packages/products/src/${f}`),
    ];
    for (const f of files) {
      const src = readFileSync(join(ROOT, f), "utf8");
      expect(src, f).not.toMatch(/sectorPlace|sector_lane|sector_source|place_code/);
    }
  });
});

describe("Census fixtures (versioned, no network)", () => {
  const DIR = join(ROOT, "packages/config/sources/census");
  const manifest = JSON.parse(readFileSync(join(DIR, "manifest.json"), "utf8")) as {
    files: {
      id: string;
      stored_as: string;
      url: string;
      retrieved: string;
      sha256: string;
      compressed: string | false;
    }[];
  };

  it("every committed file matches its manifest hash, with its source URL and date", () => {
    expect(manifest.files.map((f) => f.id).sort()).toEqual([
      // Outbound Phase 2 (decision D8): County Business Patterns, the US registry counts.
      "cbp_county_2023",
      "gazetteer_counties_2020",
      "naics_2022",
      "zcta_county_2020",
    ]);
    for (const f of manifest.files) {
      const raw = readFileSync(join(DIR, f.stored_as));
      const bytes = f.compressed === "gzip" ? gunzipSync(raw) : raw;
      expect(createHash("sha256").update(bytes).digest("hex"), f.stored_as).toBe(f.sha256);
      expect(f.url).toMatch(/^https:\/\/www2?\.census\.gov\//);
      expect(f.retrieved).toMatch(/^\d{4}-\d{2}-\d{2}$/);
    }
  });

  it("the generated config names the same sources and dates", () => {
    const n = loadNaics2022();
    const naics = manifest.files.find((f) => f.id === "naics_2022");
    expect([n.source, n.retrieved]).toEqual([naics?.url, naics?.retrieved]);
    const us = loadUsPlaces();
    for (const id of ["zcta_county_2020", "gazetteer_counties_2020"]) {
      const f = manifest.files.find((x) => x.id === id);
      expect(us.sources).toContainEqual({ url: f?.url, retrieved: f?.retrieved, version: "2020" });
    }
  });
});
