import { categorySlug } from "@ae/contracts";
import { z } from "zod";
import mappingJson from "./mapping.json" with { type: "json" };
import categoriesJson from "./maps-categories.json" with { type: "json" };
import originsJson from "./origins.json" with { type: "json" };
import { loadChSicCodes, loadNaics2022, loadPlacesConfig, loadUsPlaces } from "./os.ts";
import planJson from "./plan.json" with { type: "json" };
import sendRulesJson from "./send-rules.json" with { type: "json" };
import usRegistryJson from "./us-registry-counts.json" with { type: "json" };

/**
 * Outbound overhaul Phase 2 (PLAN-outbound.md §3.2): the Market Map's config. Business choices (which
 * categories, which places, the budget, the assumed conversion rates) live here, not in code.
 */

const withoutNote = (raw: unknown) => {
  if (!raw || typeof raw !== "object") return raw;
  const { _note: _, ...rest } = raw as Record<string, unknown>;
  return rest;
};

const SLUG = z.string().regex(/^[a-z0-9_]{2,60}$/);

export const MapsCategory = z
  .strictObject({
    /** The Google Maps category name MapsData is queried with. */
    category: z.string().min(2),
    slug: SLUG,
    pilot: z.boolean(),
    sic_codes: z.array(z.string().regex(/^\d{5}$/)).min(1),
    naics_codes: z.array(z.string().regex(/^\d{6}$/)).min(1),
    note: z.string().optional(),
  })
  .refine((c) => c.slug === categorySlug(c.category), {
    message: "slug must be the category name, normalised (it is the cell id's last part)",
    path: ["slug"],
  });
export type MapsCategory = z.infer<typeof MapsCategory>;

export const MapsCategoriesConfig = z.strictObject({
  version: z.number().int().positive(),
  categories: z.array(MapsCategory).min(1),
});
export type MapsCategoriesConfig = z.infer<typeof MapsCategoriesConfig>;

/** The crosswalk, checked: unique slugs, and every code on the Companies House and NAICS 2022 lists. */
export function loadMapsCategories(raw: unknown = categoriesJson): MapsCategoriesConfig {
  const c = MapsCategoriesConfig.parse(withoutNote(raw));
  const slugs = c.categories.map((x) => x.slug);
  if (new Set(slugs).size !== slugs.length)
    throw new Error("maps-categories.json: a slug is listed twice");
  const sic = new Set(loadChSicCodes().codes.map((x) => x.code));
  const naics = new Set(loadNaics2022().codes.map((x) => x.code));
  for (const cat of c.categories) {
    for (const s of cat.sic_codes)
      if (!sic.has(s)) throw new Error(`maps-categories.json: ${cat.slug} has unknown SIC ${s}`);
    for (const n of cat.naics_codes)
      if (!naics.has(n))
        throw new Error(`maps-categories.json: ${cat.slug} has unknown NAICS ${n}`);
  }
  return c;
}

export const MappingRegion = z.strictObject({
  market: z.enum(["UK", "US"]),
  /** UK: ONS LAD code; US: 5-digit county FIPS. */
  region_code: z.string().regex(/^(E\d{8}|\d{5})$/),
  region_name: z.string().min(2),
  country: z.enum(["uk", "us"]),
  /** MapsData's `state` for each city (England; a US state code). */
  state: z.string().min(2),
  cities: z.array(z.string().min(2)).min(1).max(50),
});
export type MappingRegion = z.infer<typeof MappingRegion>;

export const MappingConfig = z
  .strictObject({
    version: z.number().int().positive(),
    /** The whole mapping budget (Archie: £50). A cell that would take spend past it is refused. */
    budget_gbp: z.number().positive(),
    per_cell_max_cost_gbp: z.number().positive(),
    remap_days: z.number().int().positive(),
    max_emails_per_company: z.literal(1),
    limit_basis: z.literal("rows"),
    /** Category variants would leak neighbouring trades into a cell. */
    include_variants: z.literal(false),
    total_limit_max: z.number().int().positive().max(900),
    poll: z.strictObject({
      interval_ms: z.number().int().positive(),
      max_polls: z.number().int().positive(),
    }),
    regions: z.array(MappingRegion).min(1),
    free_mail_domains: z.array(z.string().regex(/^[a-z0-9.-]+\.[a-z]{2,}$/)).min(5),
    signals: z.strictObject({
      low_rating_below: z.number().min(1).max(5),
      few_reviews_below: z.number().int().positive(),
      rating_change_at_least: z.number().positive(),
    }),
    expected_margin: z.strictObject({
      /** Rule 23: placeholders until outcomes exist; every figure built on them says "assumed". */
      assumed: z.boolean(),
      reply_rate: z.number().min(0).max(1),
      close_rate_of_replies: z.number().min(0).max(1),
      _note: z.string().optional(),
    }),
    /**
     * Outbound Phase 8 (Archie's preflight approval, 2026-12-07). While Phase 8 runs (until its end is
     * recorded), mapping happens only when every preflight check passes, and only for the standing list.
     */
    phase8: z
      .strictObject({
        _note: z.string().optional(),
        /** Map only origins.json's standing list (the approved cells), nothing else. */
        only_standing: z.boolean(),
        /** The approved run: this many standing cells and this budget, or the preflight fails. */
        standing_cells: z.number().int().positive(),
        budget_gbp: z.number().positive(),
        required_keys: z.array(z.string().regex(/^[A-Z][A-Z0-9_]{2,63}$/)).min(1),
        required_sources: z.array(z.string().min(1)).min(1),
        /** Integration tools that must be pinned (schema_sha256 set) before a live call. */
        pinned_tools: z.array(z.string().min(1)).min(1),
        /**
         * Playbooks whose own kill switch must be ON during Phase 8 mapping (Archie, 2026-12-08: all six
         * spending playbooks other than market_map, every one required). Only market_map may run.
         */
        stopped_playbooks: z.array(z.string().min(1)).min(1),
        /** The temporary spend tier for mapping, back to `reverts_to` when Phase 8 ends. */
        tier: z.strictObject({
          playbook: z.string().min(1),
          tier: z.enum(["S1", "S2", "S3"]),
          reverts_to: z.literal("S0"),
          /** Backstop: reverts this many days after the raise even if Phase 8's end isn't recorded. */
          backstop_days: z.number().int().positive().max(60),
        }),
      })
      .optional(),
  })
  .refine((m) => m.per_cell_max_cost_gbp <= m.budget_gbp, {
    message: "one cell can't cost more than the whole budget",
    path: ["per_cell_max_cost_gbp"],
  });
export type MappingConfig = z.infer<typeof MappingConfig>;

/** Every region must be a known place: a LAD in places.json, or a county of an enabled US state. */
export function loadMappingConfig(raw: unknown = mappingJson): MappingConfig {
  const m = MappingConfig.parse(withoutNote(raw));
  const codes = m.regions.map((r) => r.region_code);
  if (new Set(codes).size !== codes.length)
    throw new Error("mapping.json: a region is listed twice");
  const lads = new Set(loadPlacesConfig().places.map((p) => p.lad));
  const fips = new Set(loadUsPlaces().counties.map((c) => c.fips));
  for (const r of m.regions) {
    if (r.market === "UK" && (r.country !== "uk" || !lads.has(r.region_code)))
      throw new Error(`mapping.json: ${r.region_code} isn't a known UK place`);
    if (r.market === "US" && (r.country !== "us" || !fips.has(r.region_code)))
      throw new Error(`mapping.json: ${r.region_code} isn't a county of an enabled US state`);
  }
  return m;
}

/**
 * County Business Patterns establishment counts (generated by scripts/import-cbp.ts from the committed
 * Census file): county FIPS -> NAICS -> establishments, for the enabled states and the crosswalk's codes.
 */
export const UsRegistryCounts = z.strictObject({
  source: z.url(),
  retrieved: z.iso.date(),
  version: z.string().min(4),
  sha256: z.string().regex(/^[0-9a-f]{64}$/),
  counts: z.record(
    z.string().regex(/^\d{5}$/),
    z.record(z.string().regex(/^\d{6}$/), z.number().int().nonnegative()),
  ),
});
export type UsRegistryCounts = z.infer<typeof UsRegistryCounts>;
export function loadUsRegistryCounts(raw: unknown = usRegistryJson): UsRegistryCounts {
  return UsRegistryCounts.parse(withoutNote(raw));
}

const Assumed = z.literal(true).or(z.literal(false));

/** The plan generator's config (outbound Phase 3, PLAN-outbound.md §9). */
export const PlanConfig = z
  .strictObject({
    version: z.number().int().positive(),
    stage_test_sends: z.number().int().positive().max(1000),
    stage_days: z.number().int().positive(),
    max_campaigns: z.number().int().positive(),
    /** At most this many live origin × cell × offer arms (PLAN-outbound.md §8). */
    arms_cap: z.number().int().positive().max(6),
    rejection_cooldown_days: z.number().int().positive(),
    min_margin_gbp: z.number().min(0),
    cost_per_lead_gbp: z.strictObject({
      assumed: Assumed,
      contacts_find: z.number().min(0),
      verify_email: z.number().min(0),
      report_no_rank: z.number().min(0),
      report_rank: z.number().min(0),
      write: z.number().min(0),
      send: z.number().min(0),
    }),
    stage_gate: z.strictObject({ pass: z.string().min(5), kill: z.string().min(5) }),
    capacity: z.strictObject({
      assumed: Assumed,
      sends_per_inbox_per_day: z.number().int().positive(),
      inboxes_per_domain: z.number().int().positive(),
      warmup_weeks_min: z.number().int().positive(),
      warmup_weeks_max: z.number().int().positive(),
      min_providers: z.number().int().min(2),
      domain_cost_gbp: z.number().min(0),
      inbox_cost_gbp_month: z.number().min(0),
    }),
    reply_rate_range: z
      .strictObject({
        assumed: Assumed,
        low: z.number().min(0).max(1),
        mid: z.number().min(0).max(1),
        high: z.number().min(0).max(1),
      })
      .refine((r) => r.low <= r.mid && r.mid <= r.high, "low ≤ mid ≤ high"),
  })
  .refine((p) => p.max_campaigns <= p.arms_cap, {
    message: "more campaigns than arms",
    path: ["max_campaigns"],
  });
export type PlanConfig = z.infer<typeof PlanConfig>;

export function loadPlanConfig(raw: unknown = planJson): PlanConfig {
  return PlanConfig.parse(withoutNote(raw));
}

/** The three origins' config (outbound Phase 4, PLAN-outbound.md §4). */
export const OriginsConfig = z.strictObject({
  version: z.number().int().positive(),
  /** Google Search/Maps grounding, per query the model lists (the free monthly allowance isn't counted). */
  grounding_usd_per_query: z.number().min(0),
  icp_research: z.strictObject({
    model: z.string().min(1),
    /** PLAN-outbound.md §4.2: at most 5 model calls per URL (in the window). */
    max_calls_per_url: z.number().int().positive().max(5),
    call_window_days: z.number().int().positive(),
    max_icps: z.number().int().positive().max(10),
    max_tokens: z.number().int().positive(),
    expected_cost_gbp_per_call: z.number().positive(),
    page_max_chars: z.number().int().positive(),
    /**
     * Core build Phase 4: the offer whose ASSUMED cost to serve and cost per lead fill an ICP idea
     * ticket's two costs. ICP research reads one offer page but doesn't say which catalogue offer it is,
     * so this names it (offers.json). Archie can change it; the ticket labels both costs "assumed".
     */
    idea_offer_id: z.string().min(1),
  }),
  list_build: z.strictObject({
    model: z.string().min(1),
    max_candidates: z.number().int().positive().max(50),
    max_tokens: z.number().int().positive(),
    expected_cost_gbp: z.number().positive(),
  }),
  local_lists: z.strictObject({
    hot_sector_window_days: z.number().int().positive(),
    hot_sectors_top: z.number().int().min(0),
    /** Archie's standing list: Maps category × region code. */
    standing: z.array(
      z.strictObject({ maps_category: z.string().min(1), region_code: z.string().min(1) }),
    ),
  }),
  cross_feed: z.strictObject({
    send_queue_days: z.number().int().positive(),
    incorporation_window_days: z.number().int().positive(),
  }),
  signal_priority_days: z.number().int().positive(),
  boost: z.strictObject({
    standing: z.number().int().positive(),
    icp: z.number().int().positive(),
    hot_sector: z.number().int().positive(),
  }),
  campaign: z.strictObject({
    title_targets: z
      .record(z.string(), z.strictObject({ primary: z.string().min(1), backup: z.string().min(1) }))
      .refine((r) => "default" in r, { message: "title_targets needs a default" }),
    /**
     * Per market, one pair that replaces the size-band pairs (Archie, 2026-12-07: US = Owner, then
     * President; no Managing Director in the US).
     */
    title_targets_by_market: z
      .partialRecord(
        z.enum(["UK", "US"]),
        z.strictObject({ primary: z.string().min(1), backup: z.string().min(1) }),
      )
      .optional(),
    /** Days after the first send for each step: 3 or 4 steps (PLAN-outbound.md §4.2). */
    step_days: z.array(z.number().int().min(0)).min(3).max(4),
    cap: z.number().int().positive(),
    kill_rule: z.string().min(1),
    success_line: z.string().min(1),
  }),
});
export type OriginsConfig = z.infer<typeof OriginsConfig>;

export function loadOriginsConfig(raw: unknown = originsJson): OriginsConfig {
  const top = withoutNote(raw) as Record<string, unknown>;
  return OriginsConfig.parse({ ...top, campaign: withoutNote(top.campaign) });
}

/** Outbound Phase 5 (PLAN-outbound.md §6, §8): enrichment steps, the queue and the origin split. */
export const SendRulesConfig = z
  .strictObject({
    version: z.number().int().positive(),
    /** Archie's legitimate interests assessment reference; null = no named-person sends at all. */
    lia_ref: z.string().min(3).nullable(),
    contacts_find: z.strictObject({
      max_directors: z.number().int().min(0).max(5),
      director_roles: z.array(z.string().min(1)).min(1),
    }),
    verify_email: z.strictObject({ reuse_days: z.number().int().positive() }),
    report: z.strictObject({
      page_max_chars: z.number().int().positive(),
      copyright_stale_years: z.number().int().positive(),
    }),
    queue: z.strictObject({
      horizon_days: z.number().int().positive().max(14),
      origin_split: z.strictObject({
        icp: z.number().min(0).max(1),
        signal: z.number().min(0).max(1),
        local: z.number().min(0).max(1),
      }),
      bandit_after_sends_per_origin: z.number().int().positive(),
    }),
    /** Outbound Phase 6 (PLAN-outbound.md §9): the reply agent. */
    reply: z
      .strictObject({
        /** Every reply is classified within this many minutes (the cron runs every 5). */
        classify_within_minutes: z.number().int().positive().max(60),
        /** Where a positive reply is sent to book a call; null = checkout for a priced ready offer. */
        booking_url: z.string().url().startsWith("https://").nullable(),
        /** Words that make a reply a pricing exception: always to Archie, never answered by an agent. */
        pricing_exception_words: z.array(z.string().min(2)).min(1),
        /**
         * Review M2 (2026-12-14): how far back the replies job looks for replies not yet classified. A
         * reply the classifier couldn't handle (budget refused, an error) is never dropped: it is retried
         * every tick inside this window, so it is classified once the replies budget has room again
         * (a monthly budget refills within 31 days).
         */
        retry_lookback_days: z.number().int().min(2).max(90).default(35),
      })
      .default({
        classify_within_minutes: 5,
        retry_lookback_days: 35,
        booking_url: null,
        pricing_exception_words: [
          "discount",
          "cheaper",
          "price match",
          "negotiat",
          "too expensive",
        ],
      }),
    /** Outbound Phase 6: customers (basis existing_customer). */
    customers: z
      .strictObject({ cross_sell_window_days: z.number().int().positive() })
      .default({ cross_sell_window_days: 60 }),
    /**
     * Decision D10 (Archie, 2026-12-07): the sources that are the business's OWN listing (Maps, Facebook).
     * An email or website published there marks a business-controlled domain, and (US only) a free-mail
     * address published there may be written to (basis business_published_address).
     */
    listing_sources: z.array(z.string().min(1)).default(["treg_local_business"]),
    /**
     * Decision D11 (Archie, 2026-12-07): named-person emails are switched on only when lia_ref is set AND
     * the Article 14 notice page is configured and answers 200 (checked live, fail closed).
     */
    named_person: z
      .strictObject({ notice_url: z.string().url().startsWith("https://").nullable() })
      .default({ notice_url: null }),
    /**
     * D10: a UK campaign may send letters to matched companies with no business-controlled email (to the
     * registered office). Off unless Archie turns it on; a campaign carries its own copy when approved.
     */
    letters: z
      .strictObject({ allowed: z.boolean(), offers: z.array(z.string().min(1)) })
      .default({ allowed: false, offers: [] }),
  })
  .refine(
    (c) =>
      Math.abs(
        c.queue.origin_split.icp + c.queue.origin_split.signal + c.queue.origin_split.local - 1,
      ) < 1e-9,
    { message: "the origin split must add up to 1", path: ["queue", "origin_split"] },
  );
export type SendRulesConfig = z.infer<typeof SendRulesConfig>;

export function loadSendRulesConfig(raw: unknown = sendRulesJson): SendRulesConfig {
  return SendRulesConfig.parse(withoutNote(raw));
}
