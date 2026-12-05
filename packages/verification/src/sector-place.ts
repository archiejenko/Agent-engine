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

/** Why a company's answer differs from M0's (or would, under the country-aware map). */
export type M0ChangeReason = "no_sic_now_unclassified" | "other";

export interface M0Comparison {
  /** Companies read (all of `entities`). Nothing is written. */
  companies: number;
  sector_changed: number;
  place_changed: number;
  by_reason: Record<M0ChangeReason, number>;
  /** Companies whose only SIC code is 99999 (dormant): reported whether or not they change. */
  dormant_99999: { total: number; changed: number };
  /** A few examples of "other" changes (there should be none), for checking by hand. */
  examples: { entity_id: string; m0: string; now: string; reason: M0ChangeReason }[];
}

/**
 * Dry run: what the country-aware classifier would give every Companies House company, compared with
 * M0. Reads only. M0's rule was the same UK SIC 2007 map (unchanged; the parity test checks it), first
 * match wins, and "other" for everything else, including companies with no SIC code at all. The one
 * intended change: no SIC code → "unclassified" (decision C4). Anything else is a bug, listed in
 * `examples`.
 */
export async function compareWithM0(
  storage: Storage,
  o: { batch?: number; log?: (msg: string) => void } = {},
): Promise<M0Comparison> {
  const cfg = classifyConfig();
  const ukMap = new Map<string, string>();
  for (const s of cfg.sectors.sectors)
    for (const g of s.codes) if (g.system === "sic") for (const c of g.codes) ukMap.set(c, s.key);
  const m0Sector = (sic: string[]) =>
    sic.map((c) => ukMap.get(String(c).trim())).find(Boolean) ?? "other";
  const out: M0Comparison = {
    companies: 0,
    sector_changed: 0,
    place_changed: 0,
    by_reason: { no_sic_now_unclassified: 0, other: 0 },
    dormant_99999: { total: 0, changed: 0 },
    examples: [],
  };
  let after = "";
  for (;;) {
    const rows = await storage.sectorPlace.ukInputs(after, o.batch ?? 1000);
    if (!rows.length) break;
    for (const r of rows) {
      out.companies++;
      const now = classifyBusiness(
        {
          business_id: ukBusinessIdOf(r.entity_id),
          market: "UK",
          sic_codes: r.sic_codes,
          lad_code: r.lad_code,
        },
        undefined,
        cfg,
      );
      const m0 = { sector: m0Sector(r.sic_codes), place: placeFor(r.lad_code, cfg.places).place };
      const dormant =
        r.sic_codes.length > 0 && r.sic_codes.every((c) => String(c).trim() === "99999");
      if (dormant) out.dormant_99999.total++;
      if (now.place !== m0.place) out.place_changed++;
      if (now.sector !== m0.sector) {
        out.sector_changed++;
        if (dormant) out.dormant_99999.changed++;
        const reason: M0ChangeReason =
          r.sic_codes.length === 0 && now.sector === "unclassified"
            ? "no_sic_now_unclassified"
            : "other";
        out.by_reason[reason]++;
        if (reason === "other" && out.examples.length < 10)
          out.examples.push({ entity_id: r.entity_id, m0: m0.sector, now: now.sector, reason });
      }
    }
    after = rows[rows.length - 1]?.entity_id ?? after;
    o.log?.(`compared ${out.companies.toLocaleString()} companies`);
  }
  return out;
}
