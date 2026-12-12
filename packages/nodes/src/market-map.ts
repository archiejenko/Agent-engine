import {
  loadModelsConfig,
  loadUsPlaces,
  loadUsRegistryCounts,
  loadVerificationConfig,
  type MappingConfig,
  type MappingRegion,
  type MapsCategoriesConfig,
  type UsPlaces,
  usPlaceForZip,
} from "@ae/config";
import {
  type Business,
  type Contact,
  cellIdFor,
  type Market,
  type MarketCell,
  type OfferId,
  type OffersConfig,
  type SignalRow,
} from "@ae/contracts";
import type { CellDefinition, CellMember, Storage } from "@ae/storage";
import { normaliseName, normalisePostcode, resolveEntity } from "@ae/verification";
import type { MapsRow } from "./maps-csv.ts";

/**
 * The Market Map's deterministic logic (outbound overhaul Phase 2, PLAN-outbound.md §3). No model is
 * reachable from here: every figure is computed in code (CLAUDE.md rule 4).
 */

export const MAPS_SOURCE = "treg_local_business";

const hex = async (s: string) =>
  [...new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(s)))]
    .map((x) => x.toString(16).padStart(2, "0"))
    .join("");

/**
 * A business with no registry match gets a `bz:` id from what identifies its listing: the Google Maps
 * cid when present (stable across re-maps), else market + normalised name + postcode/ZIP.
 */
export async function noRegistryId(market: Market, row: MapsRow): Promise<string> {
  const basis = row.cid
    ? `cid:${row.cid}`
    : `${market}|${normaliseName(row.name)}|${(row.postal_code ?? "").replace(/\s+/g, "")}`;
  return `bz:${(await hex(basis)).slice(0, 32)}`;
}

/** Every pilot cell: each mapping region × each pilot category. */
export function cellDefinitions(
  mapping: MappingConfig,
  categories: MapsCategoriesConfig,
): CellDefinition[] {
  const out: CellDefinition[] = [];
  for (const r of mapping.regions)
    for (const c of categories.categories.filter((x) => x.pilot))
      out.push({
        cell_id: cellIdFor(r.market, r.region_code, c.category),
        market: r.market,
        region_code: r.region_code,
        region_name: r.region_name,
        maps_category: c.category,
        sic_codes: c.sic_codes,
        naics_codes: c.naics_codes,
      });
  return out;
}

/**
 * Registry counts for every cell: Companies House companies by SIC × LAD (UK, from the entities we
 * hold) and Census CBP establishments by NAICS × county (US, from the committed file).
 */
export async function importRegistryCounts(
  storage: Storage,
  o: { ukAsOf: string; usCounts?: ReturnType<typeof loadUsRegistryCounts> },
): Promise<{ uk: number; us: number }> {
  const cells = await storage.cells.list({ includeSynthetic: true });
  const us = o.usCounts ?? loadUsRegistryCounts();
  const rows: {
    cell_id: string;
    registry_count: number;
    registry_source: string;
    registry_as_of: string;
  }[] = [];
  const ukBySic = new Map<string, Map<string, number>>();
  for (const c of cells) {
    if (c.market === "UK") {
      const key = c.sic_codes.join(",");
      if (!ukBySic.has(key))
        ukBySic.set(
          key,
          new Map((await storage.cells.ukRegistryCounts(c.sic_codes)).map((r) => [r.lad, r.n])),
        );
      rows.push({
        cell_id: c.cell_id,
        registry_count: ukBySic.get(key)?.get(c.region_code) ?? 0,
        registry_source: "companies_house",
        registry_as_of: o.ukAsOf,
      });
    } else {
      const county = us.counts[c.region_code] ?? {};
      rows.push({
        cell_id: c.cell_id,
        registry_count: c.naics_codes.reduce((s, n) => s + (county[n] ?? 0), 0),
        registry_source: "census_cbp",
        registry_as_of: us.version,
      });
    }
  }
  await storage.cells.setRegistry(rows);
  // Mapping order: the cells with the most registered businesses first.
  await storage.cells.setPriorities(
    rows.map((r) => ({ cell_id: r.cell_id, priority: r.registry_count })),
  );
  return {
    uk: rows.filter((r) => r.cell_id.startsWith("UK:")).length,
    us: rows.filter((r) => r.cell_id.startsWith("US:")).length,
  };
}

/** Where a row really is: UK by postcode (ONS LAD), US by ZIP (ZCTA → county). Never guessed. */
export async function placeRow(
  row: MapsRow,
  region: MappingRegion,
  o: { ladForPostcode: (pc: string) => Promise<string | null>; usPlaces?: UsPlaces },
): Promise<{ region_code: string | null; placed_by: string }> {
  if (region.market === "UK") {
    const pc = normalisePostcode(row.postal_code);
    const lad = pc ? await o.ladForPostcode(pc) : null;
    return lad
      ? { region_code: lad, placed_by: `lad:${lad}` }
      : { region_code: null, placed_by: "queried" };
  }
  const p = usPlaceForZip(row.postal_code, o.usPlaces ?? loadUsPlaces());
  return p.place_code
    ? { region_code: p.place_code, placed_by: p.place_source ?? `zcta:${row.postal_code}` }
    : { region_code: null, placed_by: "queried" };
}

const ROLE_LOCALS = new Set([
  "info",
  "hello",
  "contact",
  "office",
  "admin",
  "enquiries",
  "enquiry",
  "sales",
  "bookings",
  "booking",
  "reception",
  "mail",
  "team",
  "support",
  "accounts",
  "service",
  "help",
  "studio",
  "appointments",
]);
export const isRoleAddress = (email: string) => ROLE_LOCALS.has(email.split("@")[0] ?? "");

export const isClosed = (status: string | null) => /closed/i.test(status ?? "");

/** What a listing says about a business, in the offers' signal names (offers.json trigger_signals). */
export function memberSignals(
  m: Pick<CellMember, "has_website" | "rating" | "review_count">,
  s: MappingConfig["signals"],
): Set<string> {
  const out = new Set<string>();
  if (!m.has_website) out.add("no_website");
  if (m.rating !== null && m.rating < s.low_rating_below) out.add("low_rating");
  if (m.review_count !== null && m.review_count < s.few_reviews_below) out.add("few_reviews");
  return out;
}

const share = (n: number, d: number) => (d > 0 ? Math.round((n / d) * 10000) / 10000 : 0);

/** A cell's measurements from its current members (densities read stored members, never raw rows). */
export function aggregateMembers(
  members: CellMember[],
  market: Market,
  offers: OffersConfig,
  s: MappingConfig["signals"],
): Pick<
  MarketCell,
  | "treg_rows"
  | "treg_with_email"
  | "densities"
  | "ch_match_rate"
  | "corporate_share"
  | "free_mail_share"
  | "sole_trader_share"
  | "offer_fit"
> {
  const n = members.length;
  const count = (f: (m: CellMember) => boolean) => members.filter(f).length;
  const band = (f: (m: CellMember) => boolean) => ({ share: share(count(f), n), n });
  const withEmail = count((m) => m.has_email);
  const offer_fit: Partial<Record<OfferId, number>> = {};
  for (const o of offers.offers)
    offer_fit[o.offer_id] = count((m) => {
      const sig = memberSignals(m, s);
      return o.trigger_signals.some((t) => sig.has(t));
    });
  return {
    treg_rows: n,
    treg_with_email: withEmail,
    densities: {
      no_website: band((m) => !m.has_website),
      rating_lt_4: band((m) => m.rating !== null && m.rating < 4),
      rating_4_45: band((m) => m.rating !== null && m.rating >= 4 && m.rating < 4.5),
      rating_gte_45: band((m) => m.rating !== null && m.rating >= 4.5),
      reviews_lt_10: band((m) => m.review_count !== null && m.review_count < 10),
      reviews_10_50: band(
        (m) => m.review_count !== null && m.review_count >= 10 && m.review_count <= 50,
      ),
      reviews_gt_50: band((m) => m.review_count !== null && m.review_count > 50),
    },
    // Companies House reachability is UK only (MarketCell refuses it on a US cell).
    ch_match_rate:
      market === "UK"
        ? share(
            count((m) => m.registry_match),
            n,
          )
        : null,
    corporate_share:
      market === "UK"
        ? share(
            count((m) => m.recipient_type === "corporate"),
            n,
          )
        : null,
    free_mail_share: withEmail
      ? share(
          count((m) => m.free_mail),
          withEmail,
        )
      : null,
    // Not matched to a company: likely sole traders or partnerships (letters only, never cold email).
    sole_trader_share:
      market === "UK"
        ? share(
            count((m) => !m.registry_match),
            n,
          )
        : null,
    offer_fit,
  };
}

/**
 * Expected margin of a cell for each offer (rule 23: built on ASSUMED rates until outcomes exist):
 * fitting businesses × reply rate × close rate × (price − cost to serve). US prices convert at models.json.
 */
export function expectedMargins(
  cell: Pick<MarketCell, "market" | "offer_fit">,
  offers: OffersConfig,
  m: MappingConfig["expected_margin"],
  usdToGbp: number = loadModelsConfig().usd_to_gbp,
): { offer_id: OfferId; fit: number; margin_gbp: number; ready: boolean; assumed: boolean }[] {
  return offers.offers.map((o) => {
    const price =
      cell.market === "UK"
        ? (o.price_gbp ?? 0)
        : o.price_usd !== null
          ? o.price_usd * usdToGbp
          : (o.price_gbp ?? 0);
    const fit = cell.offer_fit[o.offer_id] ?? 0;
    const margin =
      fit * m.reply_rate * m.close_rate_of_replies * Math.max(0, price - o.cost_to_serve_gbp);
    return {
      offer_id: o.offer_id,
      fit,
      margin_gbp: Math.round(margin * 100) / 100,
      ready: o.fulfilment_ready,
      assumed: m.assumed || o.assumed,
    };
  });
}

export interface Burn {
  mapped: number;
  approved: number;
  contacted: number;
  cooling_down: number;
  opted_out: number;
  never_contacted: number;
}

/**
 * Lead burn, derived at read time (never stored as truth) from what happened: campaign allocations,
 * sent touches and the suppression list. A business counts once in each figure.
 */
export function computeBurn(
  memberIds: string[],
  allocations: { business_id: string; state: string }[],
  contacted: Set<string>,
  optedOut: Set<string>,
): Burn {
  const ids = new Set(memberIds);
  const inCell = allocations.filter((a) => ids.has(a.business_id));
  const approved = new Set(inCell.map((a) => a.business_id));
  const cooling = new Set(inCell.filter((a) => a.state === "cooling").map((a) => a.business_id));
  const c = [...ids].filter((id) => contacted.has(id));
  const out = [...ids].filter((id) => optedOut.has(id));
  return {
    mapped: ids.size,
    approved: approved.size,
    contacted: c.length,
    cooling_down: cooling.size,
    opted_out: out.length,
    never_contacted: [...ids].filter((id) => !contacted.has(id) && !optedOut.has(id)).length,
  };
}

/** Re-map deltas → signals (PLAN-outbound.md §3.3). Ads and rank aren't in the Maps file. */
export function remapDeltas(
  prior: Map<string, CellMember>,
  current: CellMember[],
  o: {
    firstMapping: boolean;
    run_id: string;
    at: string;
    region: string | null;
    signals: MappingConfig["signals"];
    synthetic: boolean;
  },
): SignalRow[] {
  const out: SignalRow[] = [];
  const sig = (definition_id: string, m: CellMember, value: unknown): SignalRow => ({
    signal_key: `maps:${definition_id}:${m.business_id}:${o.run_id}`,
    kind: "engine",
    definition_id,
    definition_version: 1,
    business_id: m.business_id,
    problem_id: null,
    value: JSON.stringify(value),
    fact_ids: [],
    source_id: MAPS_SOURCE,
    untrusted: true,
    market: m.market,
    region: o.region as SignalRow["region"],
    observed_at: o.at,
    valid_from: o.at,
    lane: "paid_own_use",
    run_id: o.run_id,
    synthetic: o.synthetic,
  });
  for (const m of current) {
    const p = prior.get(m.business_id);
    if (!p) {
      // On a cell's first mapping every business is new to us, not new in the market.
      if (!o.firstMapping) out.push(sig("new_business", m, { cell_id: m.cell_id }));
      continue;
    }
    if (p.has_website && !m.has_website)
      out.push(sig("lost_website", m, { before: p.domain, cell_id: m.cell_id }));
    if (
      p.rating !== null &&
      m.rating !== null &&
      Math.abs(m.rating - p.rating) >= o.signals.rating_change_at_least - 1e-9
    )
      out.push(sig("rating_change", m, { before: p.rating, after: m.rating, cell_id: m.cell_id }));
  }
  return out;
}

/** Resolution: a UK row is matched to Companies House deterministically, or kept as a `bz:` business. */
export async function resolveRow(
  storage: Storage,
  row: MapsRow,
  market: Market,
): Promise<{
  business_id: string;
  registry_match: boolean;
  /** Close call: two or more registry candidates and no shared hard id (outbound Phase 4). */
  candidates: { entity_id: string; score: number }[];
}> {
  // Outbound Phase 4 (PLAN-outbound.md §4.5): the shared dedupe order. A business another origin (or an
  // earlier mapping) already holds by domain or Maps id keeps its record.
  for (const [scheme, value] of [
    ["domain", row.domain?.toLowerCase().replace(/^www\./, "") ?? null],
    ["places_id", row.cid ? `cid:${row.cid}` : null],
  ] as const) {
    if (!value) continue;
    const id = await storage.vault.externalIds.resolve(scheme, value);
    // Another market's record never absorbs this row.
    if (id && (await storage.vault.businesses.get(id))?.market === market)
      return { business_id: id, registry_match: id.startsWith("gb-ch:"), candidates: [] };
  }
  if (market === "UK") {
    // Never a model here: a close call stays unmatched (quarantine), it is not guessed.
    const r = await resolveEntity(
      storage,
      { name: row.name, postcode: row.postal_code, domain: row.domain },
      loadVerificationConfig().resolution,
    );
    if (r.outcome === "matched")
      return { business_id: `gb-ch:${r.entity_id}`, registry_match: true, candidates: [] };
    return {
      business_id: await noRegistryId(market, row),
      registry_match: false,
      candidates:
        r.candidates.length >= 2
          ? r.candidates.map((c) => ({ entity_id: c.entity_id, score: c.score }))
          : [],
    };
  }
  return { business_id: await noRegistryId(market, row), registry_match: false, candidates: [] };
}

/** The business row for a member we don't hold yet (a registry match keeps its registry record). */
export function businessFor(
  id: string,
  row: MapsRow,
  market: Market,
  region: string | null,
  runId: string,
): Business {
  return {
    business_id: id,
    name: row.name,
    name_normalised: normaliseName(row.name) || row.name.toUpperCase(),
    market,
    region: region as Business["region"],
    status: row.business_status,
    company_type: null,
    industry_code: null,
    size_band: null,
    primary_domain: row.domain,
    merged_into: null,
    source_run_id: runId,
  };
}

/**
 * The one address kept for a business (decision D2): never a UK unmatched row's, never UK free-mail (the
 * parser drops it). D10: a US row keeps the free-mail address the business publishes on its listing.
 */
export async function contactFor(
  id: string,
  row: MapsRow,
  o: {
    market: Market;
    region: string | null;
    registry_match: boolean;
    at: string;
    synthetic: boolean;
  },
): Promise<Contact | null> {
  if (!row.email) return null;
  if (o.market === "UK" && !o.registry_match) return null;
  return {
    contact_id: `maps:${(await hex(`${id}|${row.email}`)).slice(0, 32)}`,
    business_id: id,
    // D12: in the US, any address the business publishes on its own listing is a business address,
    // named or not (D10 started with free-mail). In the UK a non-role address is still a named person.
    kind: isRoleAddress(row.email) || o.market === "US" ? "role_address" : "named_person",
    email: row.email,
    email_verified: "unknown",
    verifier_source_id: null,
    name: null,
    title: null,
    recipient_type: o.market === "UK" ? "corporate" : "unknown",
    source_id: MAPS_SOURCE,
    lane: "paid_own_use",
    confidence: 0.5,
    market: o.market,
    region: o.region as Contact["region"],
    fetched_at: o.at,
    synthetic: o.synthetic,
    provider: "mapsdata",
    tool_id: "maps_scrape_results",
  };
}

/** The region code a market's business region uses (UK nation, US state). */
export const businessRegion = (r: MappingRegion): string => (r.market === "UK" ? "ENG" : r.state);
