import {
  loadMissionSectors,
  loadPlacesConfig,
  type MissionSectors,
  missionSectorFor,
  type PlacesConfig,
  placeFor,
} from "@ae/config";
import type { SectorPlaceCoverage, SectorPlaceRow, Storage } from "@ae/storage";

/**
 * Sector and place on every company (missions plan §3). Sector: the mission sector of the company's
 * first matching 5-digit SIC code, else "other". Place: the borough or county of the registered
 * office's LAD, else null (never guessed). Used at ingest and by the backfill, so both write the same.
 */
export function classifySectorPlace(
  rows: { entity_id: string; sic_codes: string[]; lad_code: string | null }[],
  sectors: MissionSectors = loadMissionSectors(),
  places: PlacesConfig = loadPlacesConfig(),
): SectorPlaceRow[] {
  return rows.map((r) => ({
    entity_id: r.entity_id,
    sector: missionSectorFor(r.sic_codes, sectors),
    sector_map_version: sectors.version,
    ...placeFor(r.lad_code, places),
  }));
}

export interface BackfillReport {
  dry: boolean;
  processed: number;
  batches: number;
  coverage: SectorPlaceCoverage;
}

/**
 * Sets sector and place on every company that hasn't got them at the current map version. Idempotent
 * and resumable: it pages by entity_id over companies still pending, so a stopped run picks up where
 * it left off and a second run finds nothing to do. `dry` counts without writing.
 */
export async function backfillSectorPlace(
  storage: Storage,
  o: { batch?: number; dry?: boolean; log?: (msg: string) => void; maxBatches?: number } = {},
): Promise<BackfillReport> {
  const batch = o.batch ?? 500;
  const sectors = loadMissionSectors();
  const places = loadPlacesConfig();
  let after = "";
  let processed = 0;
  let batches = 0;
  for (;;) {
    if (o.maxBatches !== undefined && batches >= o.maxBatches) break;
    const rows = await storage.sectorPlace.pending(sectors.version, after, batch);
    if (!rows.length) break;
    if (!o.dry) await storage.sectorPlace.setMany(classifySectorPlace(rows, sectors, places));
    processed += rows.length;
    batches++;
    after = rows[rows.length - 1]?.entity_id ?? after;
    o.log?.(`${o.dry ? "would set" : "set"} ${processed.toLocaleString()} companies`);
  }
  return { dry: !!o.dry, processed, batches, coverage: await storage.sectorPlace.coverage() };
}
