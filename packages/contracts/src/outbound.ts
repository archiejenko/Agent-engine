import { z } from "zod";
import { BusinessId, Market } from "./vault.ts";

/**
 * Outbound overhaul (PLAN-outbound.md, approved 2026-12-05): the contracts behind the Market Map, the
 * three origins, offers, the plan generator and the lead-burn ledger. Every table they describe is in
 * migrations core 0040–0044, facts 0007 and telemetry 0006.
 */

/**
 * Where a lead came from. Deliberately NOT `lane` (which is the data-licence lane): a business found by
 * a Google Maps scrape is origin `local` and lane `paid_own_use`.
 */
export const Origin = z.enum(["icp", "signal", "local"]);
export type Origin = z.infer<typeof Origin>;

export const OfferId = z.enum(["web_build", "marketing", "video", "reputation", "sales_systems"]);
export type OfferId = z.infer<typeof OfferId>;

/** One offer as configured in packages/config/src/offers.json (a change is a new version). */
export const OfferDefinition = z
  .strictObject({
    offer_id: OfferId,
    version: z.number().int().positive(),
    name: z.string().min(1),
    /** Signal definition ids that make a business a candidate for this offer. */
    trigger_signals: z.array(z.string().regex(/^[a-z][a-z0-9_]{1,63}$/)).min(1),
    price_gbp: z.number().nonnegative().nullable(),
    price_usd: z.number().nonnegative().nullable(),
    cost_to_serve_gbp: z.number().nonnegative(),
    /** Only offers we can fulfil today are proposed for sends (decision D6: web_build only at start). */
    fulfilment_ready: z.boolean(),
    daily_fulfilment_cap: z.number().int().nonnegative(),
    /**
     * Whether its report runs Local Falcon Maps rank (Archie, 2026-12-05: marketing and reputation
     * only; web_build reports skip it).
     */
    uses_rank: z.boolean(),
    /** Prices marked assumed until Archie sets them (rule 23). */
    assumed: z.boolean(),
    notes: z.string().optional(),
  })
  .refine((o) => !o.fulfilment_ready || o.daily_fulfilment_cap > 0, {
    message: "a fulfilment-ready offer needs a daily fulfilment cap",
    path: ["daily_fulfilment_cap"],
  })
  .refine((o) => o.price_gbp !== null || o.price_usd !== null, {
    message: "an offer needs a price in at least one market",
    path: ["price_gbp"],
  });
export type OfferDefinition = z.infer<typeof OfferDefinition>;

export const OffersConfig = z
  .strictObject({
    _note: z.string().optional(),
    version: z.number().int().positive(),
    offers: z.array(OfferDefinition).min(1),
  })
  .superRefine((c, ctx) => {
    const ids = c.offers.map((o) => o.offer_id);
    if (new Set(ids).size !== ids.length)
      ctx.addIssue({ code: "custom", path: ["offers"], message: "an offer is listed twice" });
  });
export type OffersConfig = z.infer<typeof OffersConfig>;

/** A Market Map cell id: <market>:<region_code>:<maps_category_slug>. Deterministic. */
export const CellId = z.string().regex(/^(UK|US):[A-Za-z0-9]{2,12}:[a-z0-9_]{2,60}$/, {
  message: "cell_id must be <UK|US>:<region code>:<category slug>",
});
export type CellId = z.infer<typeof CellId>;

export const categorySlug = (category: string) =>
  category
    .toLowerCase()
    .normalize("NFKD")
    .replace(/[^a-z0-9]+/g, "_")
    .replace(/^_+|_+$/g, "")
    .slice(0, 60);

export const cellIdFor = (market: Market, regionCode: string, category: string) =>
  `${market}:${regionCode}:${categorySlug(category)}`;

const Share = z.number().min(0).max(1).nullable();

/** One Market Map cell's latest state (burn is derived at read time, never stored). */
export const MarketCell = z
  .strictObject({
    cell_id: CellId,
    market: Market,
    region_code: z.string().min(2),
    region_name: z.string().min(1),
    maps_category: z.string().min(1),
    sic_codes: z.array(z.string().regex(/^\d{5}$/)),
    naics_codes: z.array(z.string().regex(/^\d{2,6}$/)),
    registry_count: z.number().int().nonnegative().nullable(),
    registry_source: z.string().nullable(),
    registry_as_of: z.string().nullable(),
    treg_rows: z.number().int().nonnegative(),
    treg_with_email: z.number().int().nonnegative(),
    coverage: z.number().nonnegative().nullable(),
    densities: z.record(
      z.string(),
      z.object({ share: z.number().min(0).max(1), n: z.number().int() }),
    ),
    ch_match_rate: Share,
    corporate_share: Share,
    free_mail_share: Share,
    sole_trader_share: Share,
    offer_fit: z.partialRecord(OfferId, z.number().int().nonnegative()),
    priority: z.number().int(),
    mapped_at: z.string().nullable(),
    cost_gbp: z.number().nonnegative(),
    source_ids: z.array(z.string()),
    run_id: z.string().nullable(),
    synthetic: z.boolean(),
  })
  .refine((c) => c.cell_id === `${c.market}:${c.region_code}:${categorySlug(c.maps_category)}`, {
    message: "cell_id must be built from market, region and category",
    path: ["cell_id"],
  })
  .refine((c) => c.treg_with_email <= c.treg_rows, {
    message: "more rows with email than rows",
    path: ["treg_with_email"],
  })
  .refine((c) => c.market === "UK" || c.ch_match_rate === null, {
    message: "Companies House reachability is UK only",
    path: ["ch_match_rate"],
  });
export type MarketCell = z.infer<typeof MarketCell>;

/** The lead-burn ledger's states (PLAN-outbound.md §7). */
export const AllocationState = z.enum([
  "approved",
  "queued",
  "enriched",
  "held",
  "sent",
  "cooling",
  "released",
  "exhausted",
]);
export type AllocationState = z.infer<typeof AllocationState>;

/** What each state allows (the hard gate reads this; Phase 3 builds the gate itself). */
export const GatedAction = z.enum([
  "enrich",
  "report",
  "verify_email",
  "contacts_find",
  "write",
  "letter",
  "send",
]);
export type GatedAction = z.infer<typeof GatedAction>;

export const ALLOWED_BY_STATE: Readonly<Record<AllocationState, readonly GatedAction[]>> = {
  approved: ["enrich", "report", "verify_email", "contacts_find"],
  queued: ["enrich", "report", "verify_email", "contacts_find", "write", "letter", "send"],
  enriched: ["report", "verify_email", "contacts_find", "write", "letter", "send"],
  held: [],
  sent: [],
  cooling: [],
  released: [],
  exhausted: [],
};

/**
 * One business approved into one campaign. Created only by the plan's decision path (Archie's
 * approval), never by an agent: `approval_id` names the owner_approvals row.
 */
export const CampaignAllocation = z.strictObject({
  opportunity_id: z.string().min(1),
  version: z.number().int().positive(),
  business_id: BusinessId,
  cell_id: CellId.nullable(),
  origin: Origin,
  state: AllocationState,
  approval_id: z.string().min(1),
  plan_id: z.string().nullable(),
  approved_at: z.iso.datetime(),
  updated_at: z.iso.datetime(),
  synthetic: z.boolean(),
});
export type CampaignAllocation = z.infer<typeof CampaignAllocation>;

/** Which origins found a business (one row per origin; one business record however many find it). */
export const BusinessOrigin = z.strictObject({
  business_id: BusinessId,
  origin: Origin,
  source_id: z.string().min(1),
  first_seen_at: z.iso.datetime(),
  run_id: z.string().nullable(),
  synthetic: z.boolean(),
});
export type BusinessOrigin = z.infer<typeof BusinessOrigin>;

/** NeverBounce's raw result codes (contacts.verify_result). Only `valid` passes the send rules. */
export const VerifyResult = z.enum(["valid", "invalid", "disposable", "catchall", "unknown"]);
export type VerifyResult = z.infer<typeof VerifyResult>;
