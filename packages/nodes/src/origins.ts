import {
  loadMappingConfig,
  loadMapsCategories,
  loadOriginsConfig,
  loadUsRegistryCounts,
  loadVerificationConfig,
  type MappingConfig,
  type MapsCategoriesConfig,
  type OriginsConfig,
} from "@ae/config";
import type {
  BusinessOrigin,
  ExternalId,
  IcpDraft,
  Market,
  Origin,
  OriginSighting,
  SignalRow,
} from "@ae/contracts";
import type { IcpSegmentRow, Storage, StoredCell } from "@ae/storage";
import { normaliseName, normalisePostcode, resolveEntity } from "@ae/verification";

/**
 * The three origins (outbound Phase 4, PLAN-outbound.md §4): `icp` (from an offer URL), `signal` (the
 * existing detectors) and `local` (Maps scrapes). Everything here is deterministic: no model, no paid
 * call. One business record however many origins find it; `business_origins` holds one row per origin.
 * `origin` is never `lane`.
 */

export const ORIGIN_SOURCE: Record<Origin, string> = {
  icp: "gemini_grounding",
  signal: "companies_house",
  local: "treg_local_business",
};

const hex = async (s: string) =>
  [...new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(s)))]
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");

/** A bare, lower-case host: "https://www.Example.co.uk/x" → "example.co.uk". */
export function normDomain(d: string | null | undefined): string | null {
  if (!d) return null;
  const host = d
    .trim()
    .toLowerCase()
    .replace(/^[a-z]+:\/\//, "")
    .replace(/^www\./, "")
    .split(/[/?#:]/)[0];
  return host && /^[a-z0-9.-]+\.[a-z]{2,}$/.test(host) ? host : null;
}

/** The address part of a no-registry id: UK postcode, else US address/ZIP, else the region. */
function placeBasis(s: OriginSighting, region: string | null): string {
  const pc = s.market === "UK" ? normalisePostcode(s.postcode) : null;
  if (pc) return pc.replace(/\s+/g, "");
  if (s.postcode) return s.postcode.replace(/\s+/g, "").toUpperCase();
  if (s.address) return normaliseName(s.address);
  return region ?? "";
}

export interface SightingResolution {
  business_id: string;
  method: "registry" | "domain" | "places_id" | "name_postcode" | "name_address" | "new";
  registry_match: boolean;
  /** Close call (two candidates within the margin, no shared hard id): recorded, never guessed. */
  quarantined: boolean;
  created: boolean;
}

/**
 * Dedupe order (PLAN-outbound.md §4.5): registry id → domain → places id → name + postcode (UK, the
 * registry resolver) / name + address (US, the id basis). A close call is quarantined with its
 * candidates for resolve_adjudicate; the sighting keeps a provisional `bz:` id meanwhile.
 * With `record`, writes the business (if new), its external ids (if unclaimed) and the origin row.
 */
export async function resolveSighting(
  storage: Storage,
  s: OriginSighting,
  o: {
    origin: Origin;
    source_id?: string;
    run_id: string | null;
    at: string;
    synthetic: boolean;
    region?: string | null;
    record?: boolean;
  },
): Promise<SightingResolution> {
  const domain = normDomain(s.domain);
  const place = s.place_id?.trim() || null;
  let r: Omit<SightingResolution, "created"> | null = null;
  const num = s.company_number?.toUpperCase().trim();
  if (s.market === "UK" && num && /^[A-Z0-9]{8}$/.test(num) && (await storage.entities.get(num)))
    r = {
      business_id: `gb-ch:${num}`,
      method: "registry",
      registry_match: true,
      quarantined: false,
    };
  if (!r && domain) {
    const id = await storage.vault.externalIds.resolve("domain", domain);
    if (id)
      r = {
        business_id: id,
        method: "domain",
        registry_match: id.startsWith("gb-ch:"),
        quarantined: false,
      };
  }
  if (!r && place) {
    const id = await storage.vault.externalIds.resolve("places_id", place);
    if (id)
      r = {
        business_id: id,
        method: "places_id",
        registry_match: id.startsWith("gb-ch:"),
        quarantined: false,
      };
  }
  let candidates: { entity_id: string; score: number }[] = [];
  if (!r && s.market === "UK") {
    // Never a model here: a close call is quarantined, not guessed.
    const x = await resolveEntity(
      storage,
      { name: s.name, postcode: s.postcode ?? null, domain },
      loadVerificationConfig().resolution,
    );
    if (x.outcome === "matched")
      r = {
        business_id: `gb-ch:${x.entity_id}`,
        method: "name_postcode",
        registry_match: true,
        quarantined: false,
      };
    else candidates = x.candidates.map((c) => ({ entity_id: c.entity_id, score: c.score }));
  }
  if (!r) {
    const basis =
      place ?? `${s.market}|${normaliseName(s.name)}|${placeBasis(s, o.region ?? null)}`;
    const quarantined = candidates.length >= 2 || (candidates.length === 1 && s.market === "UK");
    r = {
      business_id: `bz:${(await hex(basis)).slice(0, 32)}`,
      method: s.market === "US" ? "name_address" : "new",
      registry_match: false,
      quarantined: quarantined && candidates.length > 0,
    };
  }
  let created = false;
  if (o.record !== false) {
    created = !(await storage.vault.businesses.get(r.business_id));
    if (created) {
      // A registry match keeps its registry name; a new business takes the sighting's. The row needs a
      // facts-store run (businesses.source_run_id), so one is opened for it.
      const entity = r.business_id.startsWith("gb-ch:")
        ? await storage.entities.get(r.business_id.slice("gb-ch:".length))
        : null;
      const run = await storage.runs.start({ kind: `origin:${o.origin}` });
      const name = entity?.name ?? s.name;
      await storage.vault.businesses.putMany([
        {
          business_id: r.business_id,
          name,
          name_normalised: entity?.name_normalised ?? (normaliseName(name) || name.toUpperCase()),
          market: s.market,
          region: (o.region ?? null) as never,
          status: entity?.company_status ?? null,
          company_type: null,
          industry_code: null,
          size_band: null,
          primary_domain: domain,
          merged_into: null,
          source_run_id: run.run_id,
        },
      ]);
      await storage.runs.finish(run.run_id, "succeeded");
    }
    await recordIds(
      storage,
      r.business_id,
      { domain, place },
      o.source_id ?? ORIGIN_SOURCE[o.origin],
      o.at,
    );
    await storage.vault.origins.addMany([
      {
        business_id: r.business_id,
        origin: o.origin,
        source_id: o.source_id ?? ORIGIN_SOURCE[o.origin],
        first_seen_at: o.at,
        run_id: o.run_id,
        synthetic: o.synthetic,
      } satisfies BusinessOrigin,
    ]);
    if (r.quarantined && created)
      await storage.quarantine.add({
        source: o.source_id ?? ORIGIN_SOURCE[o.origin],
        raw_ref: `${o.origin}:${s.name}`,
        record: { ...s, provisional_business_id: r.business_id },
        candidates,
        reason: "two or more close candidates and no shared hard id",
      });
  }
  return { ...r, created };
}

/** Domain and places ids for a business, only where no other business already holds them. */
export async function recordIds(
  storage: Storage,
  businessId: string,
  ids: { domain: string | null; place: string | null },
  sourceId: string,
  at: string,
): Promise<void> {
  const rows: ExternalId[] = [];
  for (const [scheme, value] of [
    ["domain", ids.domain],
    ["places_id", ids.place],
  ] as const)
    if (value && !(await storage.vault.externalIds.resolve(scheme, value)))
      rows.push({
        business_id: businessId,
        scheme,
        value,
        source_id: sourceId,
        confidence: 1,
        fetched_at: at,
      });
  await storage.vault.externalIds.putMany(rows);
}

// ---------------------------------------------------------------------------------------------------
// Places and TAM.

/** Mapping regions an ICP's cities (or region) name. None named → none (TAM is then market-wide). */
export function regionsFor(
  market: Market,
  names: string[],
  mapping: MappingConfig = loadMappingConfig(),
) {
  const want = names.map((n) => n.trim().toLowerCase()).filter(Boolean);
  return mapping.regions.filter(
    (r) =>
      r.market === market &&
      want.some(
        (w) =>
          r.region_name.toLowerCase() === w ||
          r.region_name.toLowerCase().startsWith(`${w} `) ||
          r.cities.some((c) => c.toLowerCase() === w),
      ),
  );
}

/** Maps categories whose registry codes overlap an ICP's (SIC for UK, NAICS for US). */
export function categoriesForCodes(
  market: Market,
  codes: string[],
  categories: MapsCategoriesConfig = loadMapsCategories(),
): string[] {
  const set = new Set(codes);
  return categories.categories
    .filter((c) => (market === "UK" ? c.sic_codes : c.naics_codes).some((x) => set.has(x)))
    .map((c) => c.category);
}

export interface IcpTam {
  registry_count: number;
  registry_source: "companies_house" | "census_cbp";
  /** Local ICPs: Maps rows already counted in the matching cells (null until any is mapped). */
  treg_count: number | null;
  /** registry − Maps, shown as is; neither number is picked (PLAN-outbound.md §4.2). */
  gap: number | null;
  cell_ids: string[];
}

/** TAM per ICP: the registry count (CH × LAD, CBP × county) and, for local buyers, the Maps count. */
export async function icpTam(
  storage: Storage,
  icp: IcpDraft,
  o: { mapping?: MappingConfig; categories?: MapsCategoriesConfig } = {},
): Promise<IcpTam> {
  const mapping = o.mapping ?? loadMappingConfig();
  const regions = regionsFor(
    icp.market,
    [...(icp.local?.cities ?? []), ...(icp.region ? [icp.region] : [])],
    mapping,
  );
  const codes = new Set(regions.map((r) => r.region_code));
  let registry = 0;
  if (icp.market === "UK") {
    for (const r of await storage.cells.ukRegistryCounts(icp.sic_codes))
      if (!codes.size || codes.has(r.lad)) registry += r.n;
  } else {
    const us = loadUsRegistryCounts();
    for (const [county, byNaics] of Object.entries(us.counts))
      if (!codes.size || codes.has(county))
        registry += icp.naics_codes.reduce((s, n) => s + (byNaics[n] ?? 0), 0);
  }
  const cells = icp.local ? await localCells(storage, icp, mapping, o.categories) : [];
  const mapped = cells.filter((c) => c.mapped_at);
  const treg = mapped.length ? mapped.reduce((s, c) => s + (c.treg_rows ?? 0), 0) : null;
  return {
    registry_count: registry,
    registry_source: icp.market === "UK" ? "companies_house" : "census_cbp",
    treg_count: treg,
    gap: treg === null ? null : registry - treg,
    cell_ids: cells.map((c) => c.cell_id),
  };
}

/** The Market Map cells a local ICP covers: its Maps categories (known ones) × its places. */
async function localCells(
  storage: Storage,
  icp: IcpDraft,
  mapping: MappingConfig,
  categories: MapsCategoriesConfig = loadMapsCategories(),
): Promise<StoredCell[]> {
  if (!icp.local) return [];
  const known = new Set(categories.categories.map((c) => c.category.toLowerCase()));
  const cats = new Set(
    [
      ...icp.local.maps_categories,
      ...categoriesForCodes(
        icp.market,
        icp.market === "UK" ? icp.sic_codes : icp.naics_codes,
        categories,
      ),
    ]
      .map((c) => c.toLowerCase())
      .filter((c) => known.has(c)),
  );
  const regions = new Set(
    regionsFor(icp.market, icp.local.cities, mapping).map((r) => r.region_code),
  );
  return (await storage.cells.list({ market: icp.market, includeSynthetic: true })).filter(
    (c) => cats.has(c.maps_category.toLowerCase()) && regions.has(c.region_code),
  );
}

// ---------------------------------------------------------------------------------------------------
// The ICP campaign compiler (deterministic, extends v4's).

export interface IcpCampaignDraft {
  origin: "icp";
  segment_id: string;
  offer_research_id: string;
  title_targets: { primary: string; backup: string };
  angle: string;
  sequence: { step: number; day: number; purpose: string }[];
  cap: number;
  kill_rule: string;
  success_line: string;
}

const SIZE_KEY = (band: string | null) => {
  const b = (band ?? "").toLowerCase();
  if (/micro|1-9|0-9|sole/.test(b)) return "micro";
  if (/small|10-49/.test(b)) return "small";
  if (/medium|50-249/.test(b)) return "medium";
  return "default";
};

/**
 * The job titles to look for (primary, then backup), from config: the market's own pair when it has one
 * (US: Owner, then President), else the size band's.
 */
export function titleTargetsFor(
  sizeBand: string | null,
  cfg: OriginsConfig = loadOriginsConfig(),
  market?: "UK" | "US",
): { primary: string; backup: string } {
  const byMarket = market ? cfg.campaign.title_targets_by_market?.[market] : undefined;
  if (byMarket) return byMarket;
  return (cfg.campaign.title_targets[SIZE_KEY(sizeBand)] ?? cfg.campaign.title_targets.default) as {
    primary: string;
    backup: string;
  };
}

const PURPOSES = [
  "first touch: the trigger and one offer",
  "follow-up: one proof point",
  "follow-up: a short close-the-loop",
  "last note: leave the door open",
];

/** One campaign draft per ICP: who to write to, the angle, a 3–4 step engine-owned sequence, cap, kill and success lines. */
export function compileIcpCampaign(
  icp: { segment_id: string; offer_research_id: string; draft: IcpDraft },
  cfg: OriginsConfig = loadOriginsConfig(),
): IcpCampaignDraft {
  const titles = titleTargetsFor(icp.draft.size_band, cfg, icp.draft.market === "US" ? "US" : "UK");
  return {
    origin: "icp",
    segment_id: icp.segment_id,
    offer_research_id: icp.offer_research_id,
    title_targets: titles,
    angle: `${icp.draft.buying_trigger} → ${icp.draft.pain}`,
    sequence: cfg.campaign.step_days.map((day, i) => ({
      step: i + 1,
      day,
      purpose: (i === cfg.campaign.step_days.length - 1 ? PURPOSES[3] : PURPOSES[i]) as string,
    })),
    cap: cfg.campaign.cap,
    kill_rule: cfg.campaign.kill_rule,
    success_line: cfg.campaign.success_line,
  };
}

// ---------------------------------------------------------------------------------------------------
// Local scrape lists and cross-feeding (PLAN-outbound.md §4.4).

export interface ScrapeEntry {
  cell_id: string;
  reason: "standing" | "icp" | "hot_sector" | "new_incorporations";
  boost: number;
  /** Map now even if the cell isn't stale (new incorporations in its category). */
  due_now: boolean;
}

/**
 * What the mapper should map first: Archie's standing list, then local ICPs' cells, then hot sectors
 * (most signals in the last 30 days). New incorporations in a cell's category bump its re-map.
 * One entry per cell: the highest reason wins.
 */
export async function localScrapeList(
  storage: Storage,
  o: { now: Date; cfg?: OriginsConfig; mapping?: MappingConfig; categories?: MapsCategoriesConfig },
): Promise<ScrapeEntry[]> {
  const cfg = o.cfg ?? loadOriginsConfig();
  const mapping = o.mapping ?? loadMappingConfig();
  const categories = o.categories ?? loadMapsCategories();
  const cells = await storage.cells.list({ includeSynthetic: true });
  const byKey = new Map(cells.map((c) => [`${c.maps_category.toLowerCase()}|${c.region_code}`, c]));
  const out = new Map<string, ScrapeEntry>();
  const add = (
    c: StoredCell | undefined,
    reason: ScrapeEntry["reason"],
    boost: number,
    due = false,
  ) => {
    if (!c) return;
    const prev = out.get(c.cell_id);
    if (!prev || prev.boost < boost)
      out.set(c.cell_id, {
        cell_id: c.cell_id,
        reason,
        boost,
        due_now: due || (prev?.due_now ?? false),
      });
    else if (due) prev.due_now = true;
  };
  for (const s of cfg.local_lists.standing)
    add(
      byKey.get(`${s.maps_category.toLowerCase()}|${s.region_code}`),
      "standing",
      cfg.boost.standing,
    );
  for (const icp of await storage.icps.list()) {
    const d = icp.filters.icp as IcpDraft | undefined;
    if (!d?.local) continue;
    for (const c of await localCells(storage, d, mapping, categories)) add(c, "icp", cfg.boost.icp);
  }
  const since = new Date(
    o.now.getTime() - cfg.local_lists.hot_sector_window_days * 86_400_000,
  ).toISOString();
  for (const market of ["UK", "US"] as const) {
    const hot = (await storage.originSignals.hotIndustries(market, since)).slice(
      0,
      cfg.local_lists.hot_sectors_top,
    );
    for (const h of hot)
      for (const cat of categoriesForCodes(market, [h.industry_code], categories))
        for (const c of cells.filter((x) => x.market === market && x.maps_category === cat))
          add(c, "hot_sector", cfg.boost.hot_sector);
  }
  // signal → local: a new incorporation in a cell's codes and place bumps that cell's re-map.
  const incSince = new Date(o.now.getTime() - cfg.cross_feed.incorporation_window_days * 86_400_000)
    .toISOString()
    .slice(0, 10);
  // Due now only if the company appeared after the cell's last mapping: one re-map, not one a tick.
  for (const inc of await storage.originSignals.incorporationsSince(incSince))
    for (const c of cells.filter(
      (x) =>
        x.market === "UK" &&
        x.region_code === inc.lad_code &&
        x.sic_codes.some((s) => inc.sic_codes.includes(s)),
    ))
      add(
        c,
        "new_incorporations",
        cfg.boost.hot_sector,
        !c.mapped_at || inc.incorporation_date > c.mapped_at.slice(0, 10),
      );
  return [...out.values()].sort((a, b) => b.boost - a.boost || a.cell_id.localeCompare(b.cell_id));
}

/** Every business with an engine signal gets its `signal` origin row (the signal track found it). */
export async function addSignalOrigins(storage: Storage, at: string): Promise<number> {
  const rows = await storage.originSignals.withoutSignalOrigin();
  await storage.vault.origins.addMany(
    rows.map((r) => ({
      business_id: r.business_id,
      origin: "signal" as const,
      source_id: ORIGIN_SOURCE.signal,
      first_seen_at: r.observed_at || at,
      run_id: null,
      synthetic: r.synthetic,
    })),
  );
  return rows.length;
}

/**
 * local → signals: a business in the send queue (allocated and queued in the last 7 days) that has a
 * places id gets its Maps listing facts as a signal row, whatever origin found it. Built from the
 * mapped row we hold (no new paid fetch here). Untrusted: it came from a scraped listing.
 */
export async function localSignalsForQueue(
  storage: Storage,
  o: { now: Date; cfg?: OriginsConfig; synthetic?: boolean },
): Promise<number> {
  const cfg = o.cfg ?? loadOriginsConfig();
  const since = new Date(
    o.now.getTime() - cfg.cross_feed.send_queue_days * 86_400_000,
  ).toISOString();
  const queued = await storage.campaignAllocations.inStates(["queued", "enriched"], since);
  const rows: SignalRow[] = [];
  for (const businessId of [...new Set(queued.map((a) => a.business_id))]) {
    const ids = await storage.vault.externalIds.forBusiness(businessId);
    if (!ids.some((x) => x.scheme === "places_id")) continue;
    const member = (await storage.cellMembers.forBusiness(businessId))[0];
    if (!member) continue;
    rows.push({
      signal_key: `local:${businessId}:${member.last_run_id}`,
      kind: "scout",
      definition_id: "maps_listing",
      definition_version: 1,
      business_id: businessId,
      problem_id: null,
      value: JSON.stringify({
        rating: member.rating,
        review_count: member.review_count,
        has_website: member.has_website,
        claimed: member.claimed,
      }),
      fact_ids: [],
      source_id: ORIGIN_SOURCE.local,
      untrusted: true,
      market: member.market,
      region: null,
      observed_at: member.last_seen_at,
      valid_from: member.last_seen_at,
      lane: "paid_own_use",
      run_id: member.last_run_id,
      synthetic: member.synthetic || (o.synthetic ?? false),
    });
  }
  await storage.vault.signals.putMany(rows);
  return rows.length;
}

/**
 * icp ↔ local: a local business that replies positively but matches no ICP becomes a candidate ICP for
 * the next icp_research run. Deterministic; no model call at reply time.
 */
export async function noteCandidateIcp(
  storage: Storage,
  r: { business_id: string; reply_id: string; at: string; synthetic: boolean },
): Promise<boolean> {
  const origins = await storage.vault.origins.forBusiness(r.business_id);
  if (!origins.some((x) => x.origin === "local")) return false;
  const members = await storage.cellMembers.forBusiness(r.business_id);
  const member = members[0];
  if (!member) return false;
  const cell = await storage.cells.get(member.cell_id);
  if (!cell) return false;
  for (const icp of await storage.icps.list()) {
    const d = icp.filters.icp as IcpDraft | undefined;
    if (!d || d.market !== cell.market) continue;
    const codes = cell.market === "UK" ? cell.sic_codes : cell.naics_codes;
    const icpCodes = cell.market === "UK" ? d.sic_codes : d.naics_codes;
    const byCategory = d.local?.maps_categories.some(
      (c) => c.toLowerCase() === cell.maps_category.toLowerCase(),
    );
    if (byCategory || codes.some((c) => icpCodes.includes(c))) return false;
  }
  return storage.candidateIcps.add({
    candidate_id: `cand_${(await hex(`${r.business_id}|${r.reply_id}`)).slice(0, 24)}`,
    business_id: r.business_id,
    reply_id: r.reply_id,
    maps_category: cell.maps_category,
    sic_codes: cell.sic_codes,
    naics_codes: cell.naics_codes,
    market: cell.market,
    region: cell.region_code,
    synthetic: r.synthetic,
    created_at: r.at,
  });
}

/**
 * Signal priority (§4.4): a business with a signal in the last 30 days gets the signal version of the
 * message; after 30 days it swaps back to the generic one. A deterministic choice, never a model's.
 */
export async function messageVersion(
  storage: Storage,
  businessId: string,
  o: { now: Date; cfg?: OriginsConfig },
): Promise<{
  version: "signal" | "generic";
  signal: { signal_key: string; definition_id: string; observed_at: string } | null;
}> {
  const days = (o.cfg ?? loadOriginsConfig()).signal_priority_days;
  const since = new Date(o.now.getTime() - days * 86_400_000).toISOString();
  const s = await storage.originSignals.latestFor(businessId, since);
  return s ? { version: "signal", signal: s } : { version: "generic", signal: null };
}

export type { IcpSegmentRow };
