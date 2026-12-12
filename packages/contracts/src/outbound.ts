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

/** next_best_offer@1's weights (outbound Phase 5, PLAN-outbound.md §8). Deterministic, ASSUMED. */
export const NextBestOfferConfig = z.strictObject({
  _note: z.string().optional(),
  version: z.number().int().positive(),
  assumed: z.boolean(),
  /** A business offered something within this many days keeps that offer (one offer per window). */
  contact_window_days: z.number().int().positive(),
  weights: z.record(z.string().regex(/^[a-z][a-z0-9_]{1,63}$/), z.number().min(0)),
  /** Engine signals (verified facts) that count as an offer trigger above a threshold. */
  engine_signals: z.array(
    z.strictObject({
      definition_id: z.string().regex(/^[a-z][a-z0-9_]*$/),
      signal: z.string().regex(/^[a-z][a-z0-9_]{1,63}$/),
      min_value: z.number(),
    }),
  ),
});
export type NextBestOfferConfig = z.infer<typeof NextBestOfferConfig>;

export const OffersConfig = z
  .strictObject({
    _note: z.string().optional(),
    version: z.number().int().positive(),
    offers: z.array(OfferDefinition).min(1),
    next_best_offer: NextBestOfferConfig.optional(),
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

/** One cell (arm) inside a proposed campaign, with the figures behind its rank. */
export const PlanCampaignCell = z.strictObject({
  cell_id: CellId,
  region_name: z.string(),
  maps_category: z.string(),
  /** Hash of the cell's measurements: a rejection holds for 30 days unless it changes. */
  data_hash: z.string().min(8),
  /** Members that fit the offer and can be emailed (not free-mail; UK: a matched company). */
  eligible: z.number().int().nonnegative(),
  allocated: z.number().int().nonnegative(),
  /** Share of the cell's mapped businesses this allocation uses up (lead burn). */
  burn_share: z.number().min(0).max(1),
  margin_gbp: z.number(),
});
export type PlanCampaignCell = z.infer<typeof PlanCampaignCell>;

const Range = z.strictObject({ low: z.number(), mid: z.number(), high: z.number() });

/**
 * A proposed campaign (PLAN-outbound.md §9): one offer × origin × market over a few cells, sized as a
 * stage-1 test. Every figure is computed in code; the rates behind them are ASSUMED (rule 23).
 */
export const PlanCampaign = z
  .strictObject({
    campaign_id: z.string().regex(/^cmp_[a-z0-9_]{4,60}$/),
    /** 1 as proposed; an edit by Archie makes the next version. */
    version: z.number().int().positive(),
    market: Market,
    offer_id: OfferId,
    origin: Origin,
    channel: z.enum(["email"]),
    /** The Market Map cells (local origin: at least one). A signal campaign has none (checked below). */
    cells: z.array(PlanCampaignCell),
    business_ids: z.array(BusinessId),
    allocation: z.number().int().nonnegative(),
    /** UK businesses with no matched company or only a free-mail address: letters, never cold email. */
    letter_only: z.number().int().nonnegative(),
    /**
     * Decision D10: this UK campaign may write letters (to the registered office) to matched companies
     * with no business-controlled email. Absent = no letters; those businesses are held.
     */
    letters_allowed: z.boolean().optional(),
    /**
     * Known bias #50 fix (2026-12-07): the job titles contacts_find looks for at a US business's own
     * domain (primary, then backup only when the primary finds nobody). Absent: the config default for
     * the business's size band.
     */
    title_targets: z
      .strictObject({ primary: z.string().min(2).max(80), backup: z.string().min(2).max(80) })
      .optional(),
    cost: z.strictObject({
      per_lead_gbp: z.number().min(0),
      enrichment_gbp: z.number().min(0),
      send_gbp: z.number().min(0),
      total_gbp: z.number().min(0),
    }),
    expected: z.strictObject({
      p_paid: z.number().min(0).max(1),
      replies: Range,
      sales: Range,
      margin_gbp: z.number(),
      payback: z.string(),
    }),
    capacity: z.strictObject({
      sends_per_day: z.number().int().nonnegative(),
      inboxes_needed: z.number().int().nonnegative(),
    }),
    stage_gate: z.strictObject({
      sends: z.number().int().positive(),
      spend_cap_gbp: z.number().min(0),
      pass: z.string(),
      kill: z.string(),
    }),
    assumed: z.boolean(),
    /**
     * An existing, already signed opportunity version the businesses join (e.g. opportunity #1 once it
     * runs on allocations), instead of a new campaign opportunity. Absent: a new `opp_<campaign>`.
     */
    target: z
      .strictObject({ opportunity_id: z.string().min(1), version: z.number().int().positive() })
      .nullable()
      .optional(),
    edited: z
      .strictObject({ from_version: z.number().int().positive(), changes: z.array(z.string()) })
      .nullable(),
  })
  .superRefine((c, ctx) => {
    if (c.origin === "local" && !c.cells.length)
      ctx.addIssue({ code: "custom", path: ["cells"], message: "a local campaign needs a cell" });
    if (c.origin === "signal" && !c.target)
      ctx.addIssue({
        code: "custom",
        path: ["target"],
        message: "a signal campaign joins a signed opportunity version",
      });
  });
export type PlanCampaign = z.infer<typeof PlanCampaign>;

/** Archie's edit of one campaign: it may only narrow it (fewer businesses, fewer cells). */
export const PlanCampaignEdit = z.strictObject({
  // At least one business: to send none, leave the campaign out (payload.exclude).
  allocation: z.number().int().positive().optional(),
  drop_cells: z.array(CellId).optional(),
});
export type PlanCampaignEdit = z.infer<typeof PlanCampaignEdit>;
export const PlanEdits = z.strictObject({ campaigns: z.record(z.string(), PlanCampaignEdit) });
export type PlanEdits = z.infer<typeof PlanEdits>;

// ---------------------------------------------------------------------------------------------------
// Outbound Phase 4: the three origins (PLAN-outbound.md §4).

/** A quote that must appear in the fetched page, or the field it supports is dropped (evidence-span rule). */
const Quotes = z.array(z.string().min(3).max(400)).min(1).max(5);

/**
 * What icp_research@1's model must return. NOT strict on purpose: unknown keys (e.g. "actions" a planted
 * instruction asked for) are stripped, never acted on. Code then drops any field whose quotes aren't in
 * the page.
 */
export const IcpModelOutput = z.object({
  offer: z.object({
    summary: z.object({ text: z.string().min(1).max(600), evidence: Quotes }).nullable(),
    proof: z.array(z.object({ text: z.string().min(1).max(300), evidence: Quotes })).max(10),
    pricing: z.array(z.object({ text: z.string().min(1).max(200), evidence: Quotes })).max(10),
  }),
  icps: z
    .array(
      z.object({
        name: z.string().min(1).max(120),
        market: Market,
        region: z.string().max(80).nullable(),
        sic_codes: z.array(z.string().regex(/^\d{5}$/)).max(10),
        naics_codes: z.array(z.string().regex(/^\d{2,6}$/)).max(10),
        size_band: z.string().max(40).nullable(),
        pain: z.string().min(1).max(300),
        buying_trigger: z.string().min(1).max(300),
        evidence: Quotes,
        /** Set when the buyer is a local business: Maps categories × cities to scrape. */
        local: z
          .object({
            maps_categories: z.array(z.string().min(1).max(60)).min(1).max(10),
            cities: z.array(z.string().min(1).max(60)).min(1).max(10),
          })
          .nullable(),
      }),
    )
    .max(20),
});
export type IcpModelOutput = z.infer<typeof IcpModelOutput>;
export type IcpDraft = IcpModelOutput["icps"][number];

/**
 * What list_build@1's model returns. Only name, domain and place id are ever kept from Maps-grounded
 * output (PLAN-outbound.md §4.2); anything else is stripped.
 */
export const ListBuildOutput = z.object({
  candidates: z
    .array(
      z.object({
        name: z.string().min(1).max(160),
        domain: z
          .string()
          .regex(/^[a-z0-9.-]+\.[a-z]{2,}$/i)
          .nullable()
          .optional(),
        place_id: z
          .string()
          .regex(/^[A-Za-z0-9_:-]{4,120}$/)
          .nullable()
          .optional(),
      }),
    )
    .max(50),
});
export type ListBuildOutput = z.infer<typeof ListBuildOutput>;

/** One origin's sighting of a business, before resolution (PLAN-outbound.md §4.5). */
export interface OriginSighting {
  market: Market;
  name: string;
  company_number?: string | null;
  domain?: string | null;
  place_id?: string | null;
  postcode?: string | null;
  address?: string | null;
}
