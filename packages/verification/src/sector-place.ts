import {
  classifySector,
  loadIndustriesConfig,
  loadMissionSectors,
  loadPlacesConfig,
  loadUsPlaces,
  type MissionSectors,
  type PlacesConfig,
  placeFor,
  type UsPlaces,
  usPlaceForZip,
} from "@ae/config";
import { type IndustryCode, sic2007 } from "@ae/contracts";
import type {
  EntityRow,
  SectorPlaceCoverage,
  SectorPlacePending,
  SectorPlaceRow,
  Storage,
} from "@ae/storage";

/**
 * Sector and place on every business, in every market (missions plan §3, country-aware plan,
 * approved 2026-12-01). Deterministic, no model (CLAUDE.md rule 4).
 *
 * - UK: Companies House SIC 2007 codes (statutory, open lane) and the registered office's LAD.
 * - US: industry codes (NAICS 2022) and a ZIP from whichever sources an opportunity connected, given
 *   by a `UsInputSource`. Until v4 Phase 6 connects them there are none, so US businesses are
 *   "unclassified" with no place, which is the truth, never a guess.
 */

export interface UsInputs {
  /** NAICS 2022 (or other versioned) codes from verified facts. */
  codes: IndustryCode[];
  /** The most restrictive lane of the facts the codes came from. */
  lane: "open" | "paid_own_use" | "licensed";
  /** The business's ZIP (5 digits or ZIP+4), from a verified address fact. */
  zip: string | null;
}

/** Looks up US inputs for a batch of business ids. */
export type UsInputSource = (businessIds: string[]) => Promise<Map<string, UsInputs>>;

/** No US sources connected yet (v4 Phase 6 connects them). */
export const NO_US_INPUTS: UsInputSource = async () => new Map();

export interface ClassifyConfig {
  sectors: MissionSectors;
  places: PlacesConfig;
  us: UsPlaces;
}

export const classifyConfig = (): ClassifyConfig => ({
  sectors: loadMissionSectors(),
  places: loadPlacesConfig(),
  us: loadUsPlaces(),
});

/** One business → its sector and place row. */
export function classifyBusiness(
  b: SectorPlacePending,
  us: UsInputs | undefined,
  cfg: ClassifyConfig = classifyConfig(),
): SectorPlaceRow {
  const uk = b.market === "UK";
  const codes = uk ? b.sic_codes.map((c) => sic2007(String(c).trim())) : (us?.codes ?? []);
  const sector = classifySector(codes, cfg.sectors);
  const place = uk ? placeFor(b.lad_code, cfg.places) : usPlaceForZip(us?.zip ?? null, cfg.us);
  return {
    business_id: b.business_id,
    sector: sector.sector,
    sector_source: sector.source,
    sector_lane: uk ? "open" : (us?.lane ?? "open"),
    sector_map_version: cfg.sectors.version,
    place: place.place,
    place_kind: place.place_kind,
    place_code: place.place_code,
    place_source: place.place_source,
    approximate: place.approximate,
  };
}

/** The UK business id of a Companies House company (as v4's backfill writes it). */
export const ukBusinessIdOf = (entityId: string) => `gb-ch:${entityId.toUpperCase()}`;

/**
 * Ingest: makes sure every company has its business row (v4's own backfill, idempotent), then
 * classifies the given companies straight away, so a changed SIC code or office is reflected at once.
 */
export async function classifyUkAtIngest(
  storage: Storage,
  entities: Pick<EntityRow, "entity_id" | "sic_codes" | "lad_code">[],
  at: string,
): Promise<number> {
  if (!entities.length) return 0;
  await storage.vault.backfill.businessesFromEntities(at, loadIndustriesConfig());
  const cfg = classifyConfig();
  const rows = entities.map((e) =>
    classifyBusiness(
      {
        business_id: ukBusinessIdOf(e.entity_id),
        market: "UK",
        sic_codes: e.sic_codes,
        lad_code: e.lad_code,
      },
      undefined,
      cfg,
    ),
  );
  for (let i = 0; i < rows.length; i += 500)
    await storage.sectorPlace.setMany(rows.slice(i, i + 500));
  return rows.length;
}

export interface SectorPlaceReport {
  dry: boolean;
  processed: number;
  batches: number;
  coverage: SectorPlaceCoverage;
}

/**
 * Sets sector and place on every business that hasn't got them at the current map version, in every
 * market (or one). Idempotent and resumable: it pages by business_id over businesses still pending, so
 * a stopped run picks up where it left off and a second run finds nothing to do. `dry` counts only.
 */
export async function backfillSectorPlace(
  storage: Storage,
  o: {
    batch?: number;
    dry?: boolean;
    log?: (msg: string) => void;
    maxBatches?: number;
    market?: "UK" | "US";
    usInputs?: UsInputSource;
  } = {},
): Promise<SectorPlaceReport> {
  const batch = o.batch ?? 500;
  const cfg = classifyConfig();
  const usInputs = o.usInputs ?? NO_US_INPUTS;
  let after = "";
  let processed = 0;
  let batches = 0;
  for (;;) {
    if (o.maxBatches !== undefined && batches >= o.maxBatches) break;
    const rows = await storage.sectorPlace.pending(
      cfg.sectors.version,
      after,
      batch,
      o.market ? { market: o.market } : {},
    );
    if (!rows.length) break;
    if (!o.dry) {
      const us = await usInputs(rows.filter((r) => r.market === "US").map((r) => r.business_id));
      await storage.sectorPlace.setMany(
        rows.map((r) => classifyBusiness(r, us.get(r.business_id), cfg)),
      );
    }
    processed += rows.length;
    batches++;
    after = rows[rows.length - 1]?.business_id ?? after;
    o.log?.(`${o.dry ? "would set" : "set"} ${processed.toLocaleString()} businesses`);
  }
  return {
    dry: !!o.dry,
    processed,
    batches,
    coverage: await storage.sectorPlace.coverage(o.market ? { market: o.market } : {}),
  };
}
