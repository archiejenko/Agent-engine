import {
  ConfidenceConfig,
  type FieldDefinition,
  FieldRegistry,
  GuardrailsConfig,
  IndustriesConfig,
  Lane,
  MarketPacksConfig,
  OffersConfig,
  OpportunityConfig,
  PortfolioConfig,
  Role,
  SourceDefinition,
  UniverseConfig,
} from "@ae/contracts";
import { z } from "zod";
import agentsJson from "./agents.json" with { type: "json" };
import allocatorJson from "./allocator.json" with { type: "json" };
import chJson from "./companies_house.json" with { type: "json" };
import confidenceJson from "./confidence.json" with { type: "json" };
import decisionsJson from "./decisions.json" with { type: "json" };
import registryJson from "./field-registry.json" with { type: "json" };
import graphPolicyJson from "./graph-policy.json" with { type: "json" };
import guardrailsJson from "./guardrails.json" with { type: "json" };
import ideaCategoriesJson from "./idea-categories.json" with { type: "json" };
import ideaFunctionsJson from "./idea-functions.json" with { type: "json" };
import ideasJson from "./ideas.json" with { type: "json" };
import industriesJson from "./industries.json" with { type: "json" };
import infraJson from "./infra.json" with { type: "json" };
import infraPricesJson from "./infra-prices.json" with { type: "json" };
import integrationsJson from "./integrations.json" with { type: "json" };
import keysJson from "./keys.json" with { type: "json" };
import lifecycleJson from "./lifecycle.json" with { type: "json" };
import marketPacksJson from "./market-packs.json" with { type: "json" };
import modelsJson from "./models.json" with { type: "json" };
import offerCopyJson from "./offer-copy.json" with { type: "json" };
import offersJson from "./offers.json" with { type: "json" };
import opportunity1Json from "./opportunity-1.json" with { type: "json" };
import opportunity1SignalJson from "./opportunity-1-signal.json" with { type: "json" };
import portfolioJson from "./portfolio.json" with { type: "json" };
import productsJson from "./products.json" with { type: "json" };
import salesLinkJson from "./sales-link.json" with { type: "json" };
import sicSectorsJson from "./sic-sectors.json" with { type: "json" };
import smartleadJson from "./smartlead.json" with { type: "json" };
import sourcesJson from "./sources.json" with { type: "json" };
import systemBudgetsJson from "./system-budgets.json" with { type: "json" };
import telegramJson from "./telegram.json" with { type: "json" };
import ticketRoutingJson from "./ticket-routing.json" with { type: "json" };
import triggersJson from "./triggers.json" with { type: "json" };
import universeJson from "./universe.lead_gen.json" with { type: "json" };
import verificationJson from "./verification.json" with { type: "json" };
import watcherJson from "./watcher.json" with { type: "json" };

/**
 * Config is data, not code. Each file is validated on load; an invalid file stops the program
 * rather than running with a guessed value.
 */
export function loadUniverseConfig(raw: unknown = universeJson): UniverseConfig {
  return UniverseConfig.parse(raw);
}

export function loadConfidenceConfig(raw: unknown = confidenceJson): ConfidenceConfig {
  return ConfidenceConfig.parse(raw);
}

/** True if a company with these SIC codes is excluded from the universe. */
export function isSicExcluded(sicCodes: readonly string[], universe: UniverseConfig): boolean {
  const excluded = new Set(universe.sic_exclude.map((s) => s.code));
  // A company is excluded only if ALL its SIC codes are excluded ones; a trading company that
  // also lists a holding-company code is kept.
  return sicCodes.length > 0 && sicCodes.every((c) => excluded.has(c));
}

export function loadConfidenceConfigChecked(raw?: unknown): ConfidenceConfig {
  const c = loadConfidenceConfig(raw);
  for (const [name, src] of Object.entries(c.sources)) {
    if (src.lane === "licensed")
      throw new Error(`source ${name} is licensed; no licensed data in this build`);
  }
  return c;
}

/** The field registry as a map. Unknown fields are not in it and must be dropped, never guessed. */
export function loadFieldRegistry(raw: unknown = registryJson): Map<string, FieldDefinition> {
  const defs = FieldRegistry.parse(raw);
  return new Map(defs.map((d) => [d.field, d]));
}

/** Short fingerprint of a config object, recorded on every run (reproducibility). */
export async function configVersion(obj: unknown): Promise<string> {
  const bytes = new TextEncoder().encode(JSON.stringify(obj));
  const hash = await crypto.subtle.digest("SHA-256", bytes);
  return [...new Uint8Array(hash)]
    .slice(0, 6)
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}

export const VerificationConfig = z.object({
  triangulation: z.object({ clear_margin: z.number().min(0).max(1) }),
  sanity: z.object({
    max_employees: z.number().int().positive(),
    revenue_per_employee_gbp: z.object({ min: z.number().positive(), max: z.number().positive() }),
  }),
  resolution: z.object({
    weights: z.object({
      name: z.number().min(0),
      postcode: z.number().min(0),
      domain: z.number().min(0),
    }),
    auto_match: z.number().min(0).max(1),
    adjudicate: z.number().min(0).max(1),
  }),
  drift: z.object({
    baseline_days: z.number().int().positive(),
    min_baseline_days: z.number().int().positive(),
    /** A source isn't judged until this many complete (not partial, not failed) runs have fed it. */
    min_complete_runs: z.number().int().positive(),
    volume_ratio_min: z.number().positive(),
    volume_ratio_max: z.number().positive(),
    null_rate_increase_max: z.number().positive(),
    match_rate_drop_max: z.number().positive(),
    mean_relative_change_max: z.number().positive(),
  }),
  golden: z.object({
    target_companies: z.number().int().positive(),
    fields: z.array(z.string()).min(1),
  }),
  reverify: z.object({
    daily_call_budget: z.number().int().positive(),
    calls_per_company: z.number().positive(),
    request_weight: z.number().positive(),
    opportunity_weight: z.number().positive(),
  }),
  website_extraction: z.object({
    page_token_budget: z.number().int().min(500).max(200_000),
    chars_per_token: z.number().positive(),
  }),
});
export type VerificationConfig = z.infer<typeof VerificationConfig>;

export function loadVerificationConfig(raw: unknown = verificationJson): VerificationConfig {
  const c = VerificationConfig.parse(raw);
  if (c.resolution.adjudicate > c.resolution.auto_match) {
    throw new Error("resolution.adjudicate must be <= resolution.auto_match");
  }
  return c;
}

export const CompaniesHouseConfig = z.object({
  api_base_url: z.url(),
  rate_limit: z.object({
    requests: z.number().int().positive(),
    window_seconds: z.number().int().positive(),
    /** Share of the documented limit we actually use, leaving headroom. */
    use_share: z.number().gt(0).max(1),
  }),
  items_per_page: z.number().int().min(1).max(100),
  max_pages: z.number().int().positive(),
  max_retries: z.number().int().min(0),
  /** How many years of officer/filing/charge/PSC history to keep in snapshots. */
  history_years: z.number().int().positive(),
  /** Filing history is the bulkiest field, so it keeps a shorter window. */
  filing_history_years: z.number().int().positive(),
  fetch_charges_only_if_flagged: z.boolean(),
});
export type CompaniesHouseConfig = z.infer<typeof CompaniesHouseConfig>;

export function loadCompaniesHouseConfig(raw: unknown = chJson): CompaniesHouseConfig {
  return CompaniesHouseConfig.parse(raw);
}

const Effort = z.enum(["low", "medium", "high", "xhigh", "max"]);
const RoleName = z.enum([
  "extractor",
  "researcher",
  "writer",
  "checker",
  "explainer",
  "adjudicator",
  "verifier",
  "planner",
]);
const PriceDate = z.string().regex(/^\d{4}-\d{2}-\d{2}$/);
/** A price change Google or Anthropic has announced: it replaces the listed price from `from` (UTC). */
const ScheduledPrice = z.object({
  from: PriceDate,
  input_usd_per_mtok: z.number().min(0),
  output_usd_per_mtok: z.number().min(0),
  cache_read_usd_per_mtok: z.number().min(0).optional(),
  cache_write_5m_usd_per_mtok: z.number().min(0).optional(),
  cache_write_1h_usd_per_mtok: z.number().min(0).optional(),
  source: z.url(),
});
export const ModelsConfig = z
  .object({
    usd_to_gbp: z.number().positive(),
    /** True while the rate is Archie's placeholder (rule 23: assumed numbers stay labelled assumed). */
    usd_to_gbp_assumed: z.boolean().default(false),
    usd_to_gbp_note: z.string().optional(),
    /** Stamped on every cost event; bump when any price changes. */
    price_table_version: z.string().min(1),
    prices_checked_at: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
    prices_source: z.url(),
    prices: z.record(
      z.string(),
      z.object({
        input_usd_per_mtok: z.number().min(0),
        output_usd_per_mtok: z.number().min(0),
        cache_read_usd_per_mtok: z.number().min(0).optional(),
        cache_write_5m_usd_per_mtok: z.number().min(0).optional(),
        cache_write_1h_usd_per_mtok: z.number().min(0).optional(),
        /** Above this many input tokens (all input, cache included) these prices apply instead. */
        long_context: z
          .object({
            over_input_tokens: z.number().int().positive(),
            input_usd_per_mtok: z.number().min(0),
            output_usd_per_mtok: z.number().min(0),
            cache_read_usd_per_mtok: z.number().min(0).optional(),
            cache_write_5m_usd_per_mtok: z.number().min(0).optional(),
            cache_write_1h_usd_per_mtok: z.number().min(0).optional(),
          })
          .optional(),
        /** Announced price changes, oldest first; applied by loadModelsConfig from their date. */
        scheduled: z.array(ScheduledPrice).optional(),
      }),
    ),
    roles: z.record(RoleName, z.object({ model: z.string().min(1), effort: Effort })),
    /** Where non-Anthropic prices come from (one official page per model). */
    other_price_sources: z
      .record(
        z.string(),
        z.object({
          source: z.url(),
          checked_at: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
          note: z.string(),
        }),
      )
      .default({}),
    /** The website extractor's model (the only place a non-Claude model may be used). */
    website_extractor: z
      .object({
        model: z.enum([
          "claude-opus-5-5",
          "claude-sonnet-5-5",
          "claude-haiku-5-5",
          "gemini-4-hydrogen",
        ]),
        fallback_model: z.enum(["claude-opus-5-5", "claude-sonnet-5-5", "claude-haiku-5-5"]),
        gemini_thinking_level: z.enum(["MINIMAL", "LOW", "MEDIUM", "HIGH", "XHIGH"]).default("LOW"),
      })
      .default({
        model: "claude-opus-5-5",
        fallback_model: "claude-opus-5-5",
        gemini_thinking_level: "LOW",
      }),
  })
  .superRefine((c, ctx) => {
    for (const m of [c.website_extractor.model, c.website_extractor.fallback_model])
      if (!c.prices[m])
        ctx.addIssue({ code: "custom", path: ["website_extractor"], message: `no price for ${m}` });
    for (const m of Object.keys(c.prices))
      if (!m.startsWith("claude-") && m !== "fake-model" && !c.other_price_sources[m])
        ctx.addIssue({
          code: "custom",
          path: ["prices", m],
          message: `no official source for ${m}`,
        });
    // Agents stay on Claude: no role may name a non-Claude model.
    for (const [role, r] of Object.entries(c.roles))
      if (!r.model.startsWith("claude-"))
        ctx.addIssue({
          code: "custom",
          path: ["roles", role],
          message: "agent roles stay on Claude",
        });
    for (const [role, r] of Object.entries(c.roles)) {
      if (!c.prices[r.model])
        ctx.addIssue({ code: "custom", path: ["roles", role], message: `no price for ${r.model}` });
    }
  });
export type ModelsConfig = z.infer<typeof ModelsConfig>;

/**
 * The models config with every scheduled price that has started by `at` applied (the latest one per
 * model wins). When any applies, price_table_version gains `+<from>`, so each cost event says which
 * prices it used.
 */
export function loadModelsConfig(raw: unknown = modelsJson, at: Date = new Date()): ModelsConfig {
  const cfg = ModelsConfig.parse(raw);
  const today = at.toISOString().slice(0, 10);
  let latest = "";
  const prices = Object.fromEntries(
    Object.entries(cfg.prices).map(([model, p]) => {
      const due = (p.scheduled ?? [])
        .filter((s) => s.from <= today)
        .sort((a, b) => a.from.localeCompare(b.from))
        .at(-1);
      if (!due) return [model, p];
      if (due.from > latest) latest = due.from;
      const { from: _from, source: _source, ...next } = due;
      const { scheduled, ...rest } = p;
      return [
        model,
        {
          ...rest,
          cache_read_usd_per_mtok: undefined,
          cache_write_5m_usd_per_mtok: undefined,
          cache_write_1h_usd_per_mtok: undefined,
          ...next,
          scheduled: scheduled?.filter((s) => s.from > today),
        },
      ];
    }),
  );
  return latest
    ? { ...cfg, prices, price_table_version: `${cfg.price_table_version}+${latest}` }
    : cfg;
}

export const InfraConfig = z.object({
  caps: z.object({
    global_per_day_gbp: z.number().positive(),
    per_playbook_per_day_gbp: z.record(z.string(), z.number().positive()),
    /**
     * Run-log steps left out of the daily caps: costs Archie approves himself (printing and postage
     * when he approves a batch). They still count in task cost and margins.
     */
    exclude_steps: z.array(z.string()).default([]),
    /** v2 Phase 3: daily cap per playbook at each tier above S0 (S0 = per_playbook_per_day_gbp). */
    spend_tiers: z
      .object({ S1: z.number().positive(), S2: z.number().positive(), S3: z.number().positive() })
      .refine((t) => t.S1 < t.S2 && t.S2 < t.S3, { message: "tiers must increase" }),
    /** Share of the weekly budget exploratory work may use (0–0.5). */
    explore_share: z.number().min(0).max(0.5),
    /** Held back before each model step, then settled at the real cost (labelled assumption). */
  }),
  /** v3 D2: value of Archie's time (OWNER_HOURLY_GBP). Labelled an assumption until Archie sets it. */
  owner: z.object({ hourly_gbp: z.number().positive(), hourly_is_assumption: z.boolean() }),
  kill_switch_default_on: z.boolean(),
  task_timeout_minutes: z.number().int().positive(),
  max_attempts: z.number().int().positive(),
  priority_by_revenue_path: z.record(z.string(), z.enum(["customer", "outreach", "internal"])),
  /** Which playbook an approved opportunity from each module runs. */
  playbook_for_module: z.record(z.string(), z.string()),
  outreach: z.object({
    followup_days: z.number().int().positive(),
    /** No new email or letter to a company contacted (or with one pending) within this many days. */
    contact_cooldown_days: z.number().int().min(0),
    /** Playbooks that count as contacting a company (across every module that feeds them). */
    contact_playbooks: z.array(z.string()).min(1),
    /** Copy rules every email and letter draft must pass (checked in code, not by the model). */
    copy_rules: z.object({
      max_observations: z.number().int().positive(),
      max_company_name_mentions: z.number().int().positive(),
      max_i_noticed: z.number().int().min(0),
      never_lead_with_fields: z.array(z.string()),
      never_lead_with_words: z.array(z.string()),
      offer_markers: z.array(z.string().min(2)).min(1),
      /** Truthful labelling (v2 rule 15): a sales approach may not pose as a survey, research or a personal note. */
      disguise_phrases: z.array(z.string().min(3)).min(1),
      min_sentences_before_offer: z.number().int().min(0),
    }),
    corporate_company_types: z.array(z.string()).min(1),
    opt_out_phrases: z.array(z.string()).min(1),
    contact_policy: z.record(
      z.string(),
      z.object({
        max_recipients_per_send: z.number().int().positive(),
        max_attempts_without_reply: z.number().int().positive(),
        min_days_between: z.number().min(0),
      }),
    ),
  }),
  autonomy: z.object({
    window: z.number().int().positive(),
    min_tasks: z.number().int().positive(),
    min_success: z.number().min(0).max(1),
    min_no_edit: z.number().min(0).max(1),
    max_breaches: z.number().int().min(0),
    l2_review_sample: z.number().min(0).max(1),
  }),
  /** Modules start in pilot (limited weekly volume) and go live only with backtest lift ≥ min_live_lift. */
  modules: z.object({
    pilot_weekly_limit: z.number().int().positive(),
    min_live_lift: z.number().positive(),
    calibration_min_closed: z.number().int().positive(),
    calibration_min_positives: z.number().int().positive(),
    calibration_blend: z.number().min(0).max(1),
  }),
  sender: z.object({
    name: z.string().min(1),
    company: z.string().min(1),
    address: z.string().min(1),
    from_email: z.string().min(3),
    opt_out_text: z.string().min(10),
    /**
     * Trading disclosures (Companies Act 2006 / Company Names regulations): printed on every letter,
     * email and web page we send or serve. Placeholders until cutover; real sends refuse to run while
     * the company number is the placeholder.
     */
    legal: z.object({
      registered_name: z.string().min(2),
      registered_in: z.string().min(2),
      company_number: z.string().regex(/^[A-Z0-9]{8}$/),
      registered_office: z.string().min(5),
    }),
    /** Printed at the foot of every letter (post isn't covered by PECR, but GDPR's right to object is). */
    letter_opt_out_text: z
      .string()
      .min(10)
      .refine((t) => ["{email}", "{code}", "{url}"].every((k) => t.includes(k)), {
        message: "the letter opt-out line must include {email}, {code} and {url}",
      }),
  }),
  /** v2 measurement: cold-start priors (assumptions), holdout, expected-value send gate. */
  measurement: z.object({
    priors: z.object({
      /** P(reply | sent) before any real outcomes. ASSUMPTION. */
      reply_rate: z.number().min(0).max(1),
      /** P(paid | reply) before any real outcomes. ASSUMPTION. */
      close_rate: z.number().min(0).max(1),
      /** £ a paying customer is worth in their first year (setup + 12 months). ASSUMPTION. */
      first_year_value_gbp: z.number().nonnegative(),
      /** How many sends the prior counts as (Beta pseudo-count): bigger = slower to move. */
      strength: z.number().positive(),
    }),
    /** Share of each outreach cohort sent to random, unranked eligible companies (0.10–0.20). */
    holdout_share: z.number().min(0.1).max(0.2),
    /** Send a letter only when EV ≥ k × letter cost. */
    letter_ev_k: z.number().positive(),
    email_send_cost_gbp: z.number().min(0),
    /** Skip letters to registered offices flagged as an accountant's/agent's (no trading address held). */
    skip_flagged_registered_offices: z.boolean(),
    /** A demo-page beacon updates the latest visit to that page within this window. */
    demo_visit_window_minutes: z.number().int().positive(),
  }),
  /** sme_letter: postal letters + demo homepage for leads we can't email. */
  letters: z.object({
    /** Playbook to use instead of these when a lead has no emailable address. */
    fallback_for: z.array(z.string()).min(1),
    playbook: z.string().min(1),
    /** Where demo pages are served (the QR code points here). Set a real host at cutover. */
    demo_base_url: z.url(),
    /** A new print batch is assembled at most this often. */
    batch_every_days: z.number().int().positive(),
    /** Demo pages stop working this many days after their batch is approved. */
    demo_expiry_days: z.number().int().positive(),
    /** Accountant/formation-agent registered offices: shared by ≥ this many companies → flag. */
    shared_address_threshold: z.number().int().min(2),
    accountant_keywords: z.array(z.string().min(2)).min(1),
    /** Per printed letter (paper, toner, envelope) and per stamp; added to the task's cost on approval. */
    print_cost_gbp: z.number().min(0),
    postage_gbp: z.number().min(0),
  }),
});
export type InfraConfig = z.infer<typeof InfraConfig>;
export function loadInfraConfig(raw: unknown = infraJson): InfraConfig {
  return InfraConfig.parse(raw);
}

export const ProductsConfig = z.object({
  x402: z.object({
    x402_version: z.literal(2),
    /** CAIP-2 network: eip155:84532 = Base Sepolia (testnet), eip155:8453 = Base mainnet. */
    network: z.string().regex(/^eip155:\d+$/),
    asset: z.string().regex(/^0x[0-9a-fA-F]{40}$/),
    asset_decimals: z.number().int().positive(),
    /** The token's EIP-712 domain (USDC: Base Sepolia "USDC"/"2"; Base mainnet "USD Coin"/"2"). */
    eip712: z.object({ name: z.string().min(1), version: z.string().min(1) }),
    max_timeout_seconds: z.number().int().positive(),
    prices_usd: z.object({ cached: z.number().positive(), premium: z.number().positive() }),
    cost_per_call_gbp: z.object({ cached: z.number().min(0), premium: z.number().min(0) }),
    facilitator_fee_gbp: z.number().min(0),
  }),
  monitoring: z.object({
    monthly_gbp: z.number().positive(),
    per_alert_gbp: z.number().positive(),
  }),
  human_check: z.object({ price_gbp: z.number().positive() }),
  /** v2 Phase 4: "claim this site" (setup fee + monthly subscription). Prices are Archie's to set. */
  claim_site: z.object({
    setup_fee_gbp: z.number().positive(),
    monthly_gbp: z.number().positive(),
    details_wait_days: z.number().int().min(1).max(365),
    publish_wait_days: z.number().int().min(1).max(365),
    human_minutes_target: z.number().positive(),
    base_url: z.string().url(),
    terms_version: z.string().min(1),
    /** The one line describing the offer on a checkout link's page (Archie, 2026-12-04). */
    offer_line: z.string().min(10).max(200),
    terms: z.array(z.string().min(1)).min(3),
  }),
  blind_verifier: z.object({
    base_rate: z.number().gt(0).max(1),
    min_rate: z.number().gt(0).max(1),
    max_rate: z.number().gt(0).max(1),
    window: z.number().int().positive(),
    sensitivity: z.number().positive(),
  }),
});
export type ProductsConfig = z.infer<typeof ProductsConfig>;
export function loadProductsConfig(raw: unknown = productsJson): ProductsConfig {
  return ProductsConfig.parse(raw);
}

export const rawConfig = {
  products: productsJson,
  infra: infraJson,
  models: modelsJson,
  companies_house: chJson,
  universe: universeJson,
  confidence: confidenceJson,
  registry: registryJson,
  verification: verificationJson,
  triggers: triggersJson,
  decisions: decisionsJson,
  agents: agentsJson,
  watcher: watcherJson,
  system_budgets: systemBudgetsJson,
  ticket_routing: ticketRoutingJson,
  keys: keysJson,
  idea_categories: ideaCategoriesJson,
  idea_functions: ideaFunctionsJson,
  infra_prices: infraPricesJson,
  graph_policy: graphPolicyJson,
  ideas: ideasJson,
  integrations: integrationsJson,
  offers: offersJson,
};

/** The company number used until Archie sets the real one (real sends refuse to run with it). */
export const PLACEHOLDER_COMPANY_NUMBER = "00000000";

/** One line with every trading disclosure, for letters, emails and web pages. */
export function tradingDisclosure(sender: InfraConfig["sender"]): string {
  const l = sender.legal;
  return `${l.registered_name}. Registered in ${l.registered_in}, company number ${l.company_number}. Registered office: ${l.registered_office}.`;
}

/** True while the trading details are still placeholders (blocks real sends). */
export function legalDetailsArePlaceholders(sender: InfraConfig["sender"]): boolean {
  return (
    sender.legal.company_number === PLACEHOLDER_COMPANY_NUMBER ||
    /placeholder/i.test(sender.legal.registered_office)
  );
}

const SectorCards = z.array(z.tuple([z.string().min(2), z.string().min(10)])).length(3);
export const SicSectors = z.object({
  sectors: z.array(
    z.object({
      key: z.string(),
      divisions: z.array(z.number().int().min(1).max(99)).min(1),
      label: z.string(),
      cards: SectorCards,
    }),
  ),
  default: z.object({ key: z.string(), label: z.string(), cards: SectorCards }),
});
export type SicSectors = z.infer<typeof SicSectors>;
export function loadSicSectors(raw: unknown = sicSectorsJson): SicSectors {
  return SicSectors.parse(raw);
}

/** Sector copy for a company's SIC codes (first code that matches a division), else the default. */
export function sectorFor(sicCodes: string[], sectors: SicSectors = loadSicSectors()) {
  for (const code of sicCodes) {
    const division = Number(String(code).slice(0, 2));
    const hit = sectors.sectors.find((s) => s.divisions.includes(division));
    if (hit) return hit;
  }
  return sectors.default;
}

/** Reactive trigger rules (v2 Phase 2): which change events act, and which may call the model. */
export const TriggerRule = z.object({
  id: z.string().regex(/^[a-z][a-z0-9_]*$/),
  kind: z.enum(["company", "filing", "officers", "psc", "charges", "insolvency"]),
  scope: z.enum(["universe", "opportunity", "watched_or_opportunity"]),
  /** Every key must match: the event's value (or any of its values) is one of the listed values. */
  match: z.record(z.string(), z.array(z.string()).min(1)),
  action: z.enum(["reverify", "reverify_and_alert", "explain"]),
  model: z.boolean(),
});
export type TriggerRule = z.infer<typeof TriggerRule>;
export const TriggersConfig = z
  .object({
    max_events_per_batch: z.number().int().min(1).max(10_000),
    fallback_poll: z.object({
      feed_stale_minutes: z.number().int().min(1),
      entities_per_poll: z.number().int().min(1).max(1000),
    }),
    rules: z.array(TriggerRule).min(1),
  })
  .refine((c) => new Set(c.rules.map((r) => r.id)).size === c.rules.length, {
    message: "rule ids must be unique",
  })
  .refine((c) => c.rules.every((r) => r.model === (r.action === "explain")), {
    message: "only the explain action calls the model, and it must say model: true",
  });
export type TriggersConfig = z.infer<typeof TriggersConfig>;
export function loadTriggersConfig(raw: unknown = triggersJson): TriggersConfig {
  return TriggersConfig.parse(raw);
}

/** v3 Needs-you queue: deadlines per decision type (hours), lead cap, digest hour. */
export const DecisionsConfig = z.object({
  deadline_hours: z.record(z.string(), z.number().positive()),
  max_open_leads: z.number().int().min(1).max(1000),
  digest_hour_utc: z.number().int().min(0).max(23),
  /** An external action whose outcome is unknown shows on Needs you only after this many minutes. */
  uncertain_effect_grace_minutes: z.number().int().min(1).max(1440).default(15),
  /** Runway (days) below which one "Top up or pause" decision opens (cockpit U3). */
  low_runway_days: z.number().positive().max(365).default(14),
  /**
   * Core build Phase 3 (Archie's decision T3): a deadline that would expire in the night (London) moves
   * to the next morning, so no safe default applies while Archie is asleep.
   */
  night_deadlines: z
    .object({
      time_zone: z.string().min(1),
      start_hour: z.number().int().min(0).max(23),
      end_hour: z.number().int().min(0).max(23),
      extend_to_hour: z.number().int().min(0).max(23),
    })
    .refine((w) => w.extend_to_hour >= w.end_hour, {
      message: "the morning deadline must be after the night ends",
    })
    .default({ time_zone: "Europe/London", start_hour: 22, end_hour: 7, extend_to_hour: 9 }),
});
export type DecisionsConfig = z.infer<typeof DecisionsConfig>;

/**
 * Core build Phase 3 (Archie's decisions T1-T3, 2026-12-13): the Telegram channel's rules. The policy
 * classes are read by packages/guardrails/src/telegram-policy.ts; nothing else decides what a phone may
 * approve.
 */
export const TELEGRAM_CLASSES = ["no", "spend", "send", "dashboard"] as const;
export type TelegramClass = (typeof TELEGRAM_CLASSES)[number];
export const TelegramConfig = z.object({
  limits: z.object({
    max_gbp: z.number().nonnegative().max(1000),
    max_contacts: z.number().int().nonnegative().max(10_000),
  }),
  /** Follow-up 3: the most Telegram may approve in total over any rolling window (assumed £100). */
  rolling_24h: z.object({
    max_gbp: z.number().nonnegative().max(10_000),
    window_hours: z.number().positive().max(168),
    assumed: z.boolean(),
  }),
  quiet_hours: z.object({
    time_zone: z.string().min(1),
    start_hour: z.number().int().min(0).max(23),
    end_hour: z.number().int().min(0).max(23),
  }),
  digest_hour_london: z.number().int().min(0).max(23),
  send: z.object({
    per_tick: z.number().int().min(1).max(100),
    min_interval_ms: z.number().int().min(0).max(60_000),
    timeout_ms: z.number().int().min(1000).max(60_000),
    retries: z.number().int().min(0).max(5),
    // Telegram's own limit is 4,096 characters after entities parsing; we stay well below it.
    max_chars: z.number().int().min(200).max(4000),
    alert_lookback_minutes: z.number().int().min(1).max(10_080),
  }),
  code_ttl_days: z.number().int().min(1).max(30),
  max_body_bytes: z.number().int().min(1024).max(1_048_576),
  urgent_alert_kinds: z.array(z.string()),
  urgent_decision_types: z.array(z.string()),
  ask: z.object({
    max_question_chars: z.number().int().min(10).max(4000),
    max_tokens: z.number().int().min(50).max(4000),
    per_tick: z.number().int().min(1).max(20),
  }),
  policy: z.record(z.string(), z.record(z.string(), z.enum(TELEGRAM_CLASSES))),
});
export type TelegramConfig = z.infer<typeof TelegramConfig>;
export function loadTelegramConfig(raw: unknown = telegramJson): TelegramConfig {
  return TelegramConfig.parse(raw);
}
/** v3 Phase 5: the key catalogue (names and dependants only; values never live in config). */
export const KeyEntry = z.object({
  name: z.string().regex(/^[A-Z][A-Z0-9_]{2,63}$/),
  label: z.string().min(1),
  host: z.string().min(1),
  purpose: z.string().min(1),
  model: z.boolean(),
  playbooks: z.array(z.string()),
  tools: z.array(z.string()),
  /** Other names the same key may be saved under; tried in order when `name` isn't set. */
  aliases: z.array(z.string().regex(/^[A-Z][A-Z0-9_]{2,63}$/)).default([]),
});
export type KeyEntry = z.infer<typeof KeyEntry>;
export const KeysConfig = z
  .object({ keys: z.array(KeyEntry).min(1) })
  .refine((c) => new Set(c.keys.map((k) => k.name)).size === c.keys.length, "duplicate key name");
export type KeysConfig = z.infer<typeof KeysConfig>;
export function loadKeysConfig(raw: unknown = keysJson): KeysConfig {
  return KeysConfig.parse(raw);
}

/** The seeded ideas' categories → nearest node in brain/taxonomy.md (null = Archie to place). */
export const IdeaCategoriesConfig = z.object({
  categories: z.record(
    z.string().min(1),
    z.object({ node: z.string().min(1).nullable(), why: z.string().min(1) }),
  ),
});
export type IdeaCategoriesConfig = z.infer<typeof IdeaCategoriesConfig>;
export function loadIdeaCategoriesConfig(raw: unknown = ideaCategoriesJson): IdeaCategoriesConfig {
  return IdeaCategoriesConfig.parse(raw);
}

/** Per-idea function for ideas whose category has no single node. Every value is an estimate. */
export const IdeaFunctionsConfig = z.object({
  assigned_by: z.string().min(1),
  assigned_at: z.string().min(1),
  ideas: z.record(z.string().regex(/^I\d{3,}$/), z.string().min(1)),
});
export type IdeaFunctionsConfig = z.infer<typeof IdeaFunctionsConfig>;
export function loadIdeaFunctionsConfig(raw: unknown = ideaFunctionsJson): IdeaFunctionsConfig {
  return IdeaFunctionsConfig.parse(raw);
}
/** Categories that name an industry: an idea in one carries it as its market industry. */
export const INDUSTRY_CATEGORIES = [
  "Property and construction",
  "Professional services",
  "Local consumer businesses",
  "Traditional industries",
  "E-commerce and marketplaces",
] as const;

/** Cloudflare unit rates for allocating infra cost per step (graph plan, G0). */
export const InfraPricesConfig = z.object({
  price_table_version: z.string().min(1),
  checked_at: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
  plan_usd_per_month: z.number().min(0),
  rates: z.record(
    z.string(),
    z.object({
      usd_per_unit: z.number().min(0),
      included_per_month: z.number().min(0),
      source: z.string().min(1),
    }),
  ),
});
export type InfraPricesConfig = z.infer<typeof InfraPricesConfig>;
export function loadInfraPricesConfig(raw: unknown = infraPricesJson): InfraPricesConfig {
  return InfraPricesConfig.parse(raw);
}

/** Task graph policy: every bound lives here (graph plan). */
export const GraphPolicy = z.object({
  limits: z.object({
    max_nodes: z.number().int().min(1).max(100),
    max_depth: z.number().int().min(1).max(50),
    max_loop_iterations: z.number().int().min(1).max(10),
    max_fanout_width: z.number().int().min(1).max(50),
    max_fanout_items: z.number().int().min(1).max(1000),
    max_workflow_steps: z.number().int().min(1).max(10000),
    steps_per_node: z.number().int().min(1).max(10),
  }),
  sandbox: z.object({
    max_cost_per_attempt_gbp: z.number().positive(),
    max_cost_per_graph_gbp: z.number().positive(),
    max_attempts: z.number().int().min(1).max(10),
    max_probes: z.number().int().min(0).max(10),
    probe_max_nodes: z.number().int().min(1).max(25),
    min_failure_scenarios: z.number().int().min(1),
  }),
  runtime: z.object({
    approval_timeout_days: z.number().int().min(1).max(365),
    role_node_timeout_margin_s: z.number().int().min(0),
    role_node_timeout_max_s: z.number().int().min(60).max(1800),
    /** A core node waiting for its model batch sleeps this long between checks (v4 Phase 4b). */
    batch_wait_s: z.number().int().min(60).max(86_400),
    /** ...and gives up (the run fails, nothing sent) after this many checks. */
    batch_wait_max_rounds: z.number().int().min(1).max(200),
    /** A send refused by a tool's per-minute limit waits a minute and retries, at most this many times. */
    rate_limit_wait_max_rounds: z.number().int().min(1).max(1440),
    state_value_max_bytes: z.number().int().positive().max(1_048_576),
    budget_alert_thresholds: z.array(z.number().gt(0).max(1)).min(1),
  }),
  budget: z.object({ ev_share: z.number().gt(0).max(1) }),
  autonomy: z.object({ bespoke_max: z.enum(["L0", "L1", "L2", "L3"]) }),
  guardrails: z.object({
    outreach_send_tools: z.array(z.string().min(1)),
    untrusted_output_tools: z.array(z.string().min(1)),
  }),
  promotion: z.object({
    min_live_runs: z.number().int().min(1),
    max_breaches: z.number().int().min(0),
    wilson_z: z.number().positive(),
    min_success_lower_bound: z.number().min(0).max(1),
    /** A finished run is settled (its success metric read from the ledger) this many days after it ends. */
    settle_after_days: z.number().int().min(0),
  }),
});
export type GraphPolicy = z.infer<typeof GraphPolicy>;
export function loadGraphPolicy(raw: unknown = graphPolicyJson): GraphPolicy {
  return GraphPolicy.parse(raw);
}

export function loadDecisionsConfig(raw: unknown = decisionsJson): DecisionsConfig {
  return DecisionsConfig.parse(raw);
}

/**
 * Core build Phase 2 (Archie's decision E): the seven named agents. A label over existing playbooks:
 * each playbook belongs to exactly one agent, each agent has a tool allowlist and a daily cap (assumed).
 */
export const AGENT_IDS = [
  "researcher",
  "market_mapper",
  "list_builder",
  "enricher",
  "campaign_manager",
  "watcher",
  "fixer",
] as const;
export const AgentId = z.enum(AGENT_IDS);
export type AgentId = z.infer<typeof AgentId>;
export const AgentsConfig = z
  .object({
    caps_are_assumed: z.boolean(),
    agents: z
      .array(
        z
          .object({
            id: AgentId,
            title: z.string().min(1),
            purpose: z.string().min(1),
            playbooks: z.array(z.string().min(1)),
            model: z.string().min(1).nullable(),
            daily_cap_gbp: z.number().nonnegative(),
          })
          .strict(),
      )
      .length(AGENT_IDS.length),
  })
  .superRefine((c, ctx) => {
    const ids = new Set(c.agents.map((a) => a.id));
    if (ids.size !== AGENT_IDS.length)
      ctx.addIssue({ code: "custom", message: "each of the seven agents appears exactly once" });
    const owner = new Map<string, string>();
    for (const a of c.agents)
      for (const p of a.playbooks) {
        if (owner.has(p))
          ctx.addIssue({
            code: "custom",
            message: `playbook ${p} belongs to both ${owner.get(p)} and ${a.id}`,
          });
        owner.set(p, a.id);
      }
  });
export type AgentsConfig = z.infer<typeof AgentsConfig>;

/** Core build Phase 5: the watcher's thresholds (watcher.json). All assumed until Archie confirms them. */
export const WatcherConfig = z.object({
  _note: z.string().optional(),
  _record_only_note: z.string().optional(),
  _explain_note: z.string().optional(),
  assumed: z.boolean(),
  every_minutes: z.number().int().min(5).max(60),
  stalled_runs: z.object({
    median_multiple: z.number().positive(),
    min_minutes: z.number().positive(),
  }),
  failed_runs: z.object({ lookback_hours: z.number().positive() }),
  sends_lookback_days: z.number().positive(),
  negative_trend: z.object({
    window: z.number().int().min(10),
    rise_points: z.number().positive(),
    classes: z.array(z.string()).min(1),
  }),
  spend_velocity: z.object({
    multiple: z.number().min(1),
    min_gbp: z.number().nonnegative(),
    trailing_days: z.number().int().min(1),
  }),
  blocked_tickets: z.object({ hours: z.number().positive() }),
  record_only_from: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
  record_only_days: z.number().int().min(0),
  record_only_checks: z.array(z.string()),
  // The 2-attempt limit is Archie's rule; the config can lower it, never raise it.
  fixes: z.object({ max_attempts: z.number().int().min(0).max(2) }),
  explain: z.object({
    // Review fix 1+2: the explainer's cost is held at its worst case by the spend gateway (from
    // max_tokens), so there is no separate estimate.
    max_tokens: z.number().int().min(50).max(1000),
  }),
});
export type WatcherConfig = z.infer<typeof WatcherConfig>;
/**
 * Review fix 1+2 (2026-12-14): named system budgets for model and paid calls that have no task and no
 * ticket (system-budgets.json). Each is a monthly ticket; per_hour_gbp is an optional hard hourly cap.
 */
export const SystemBudgetsConfig = z.object({
  _note: z.string().optional(),
  assumed: z.boolean(),
  budgets: z.record(
    z.string().regex(/^[a-z_]+$/),
    z.object({
      title: z.string().min(1),
      playbook: z.string().min(1),
      monthly_gbp: z.number().nonnegative(),
      per_hour_gbp: z.number().positive().optional(),
    }),
  ),
});
export type SystemBudgetsConfig = z.infer<typeof SystemBudgetsConfig>;
export function loadSystemBudgetsConfig(raw: unknown = systemBudgetsJson): SystemBudgetsConfig {
  return SystemBudgetsConfig.parse(raw);
}
export function loadWatcherConfig(raw: unknown = watcherJson): WatcherConfig {
  return WatcherConfig.parse(raw);
}
export type AgentDef = AgentsConfig["agents"][number];

/** Loads the agents. With `infra`, refuses any agent whose daily cap is above the global daily cap. */
export function loadAgentsConfig(raw: unknown = agentsJson, infra?: InfraConfig): AgentsConfig {
  const c = AgentsConfig.parse(raw);
  if (infra)
    for (const a of c.agents)
      if (a.daily_cap_gbp > infra.caps.global_per_day_gbp + 1e-9)
        throw new Error(
          `agent ${a.id}: daily cap £${a.daily_cap_gbp} is above the global daily cap £${infra.caps.global_per_day_gbp}`,
        );
  return c;
}

/** The agent that owns a playbook's work, or null when no agent does (a config test keeps that empty). */
export function agentForPlaybook(c: AgentsConfig, playbook: string): AgentDef | null {
  return c.agents.find((a) => a.playbooks.includes(playbook)) ?? null;
}

/** Core build Phase 2: which ticket a task belongs to when its caller doesn't name one. */
export const TicketRoutingConfig = z.object({
  caps_are_assumed: z.boolean(),
  rules: z
    .array(
      z
        .object({
          pattern: z.string().refine((p) => {
            try {
              new RegExp(p);
              return true;
            } catch {
              return false;
            }
          }, "not a valid pattern"),
          subject: z.string().min(1),
          type: z.enum(["task", "idea", "campaign"]).default("task"),
          title: z.string().min(1).max(200),
          budget_cap_gbp: z.number().nonnegative(),
        })
        .strict(),
    )
    .min(1),
});
export type TicketRoutingConfig = z.infer<typeof TicketRoutingConfig>;
export function loadTicketRoutingConfig(raw: unknown = ticketRoutingJson): TicketRoutingConfig {
  return TicketRoutingConfig.parse(raw);
}

/** The ticket a source_ref routes to (first matching rule), or null: such a task is refused. */
export function routeTicket(
  c: TicketRoutingConfig,
  sourceRef: string,
  at: Date,
): {
  subject: string;
  type: "task" | "idea" | "campaign";
  title: string;
  budget_cap_gbp: number;
} | null {
  const month = at.toISOString().slice(0, 7);
  for (const r of c.rules) {
    const m = new RegExp(r.pattern).exec(sourceRef);
    if (!m) continue;
    const fill = (t: string) => t.replaceAll("$1", m[1] ?? "").replaceAll("{month}", month);
    return {
      subject: fill(r.subject),
      type: r.type,
      title: fill(r.title),
      budget_cap_gbp: r.budget_cap_gbp,
    };
  }
  return null;
}

/** v3 Phase 6: scouting fields, idea-card cost model, test defaults (placeholders until Archie sets them). */
const KillCriterionCfg = z.object({
  metric: z.enum([
    "demo_visits_per_100_sends",
    "replies_per_100_sends",
    "paid_per_100_sends",
    "spend_gbp",
  ]),
  op: z.enum(["<", ">="]),
  threshold: z.number().finite(),
  by_day: z.number().int().min(1),
});
export const IdeasConfig = z.object({
  auto_start_test_gbp: z.number().nonnegative(),
  auto_start_is_assumption: z.boolean(),
  buyers: z.array(z.string().min(1)).min(1),
  fields: z
    .array(
      z.object({
        id: z.string().regex(/^[a-z][a-z0-9_]{1,40}$/),
        name: z.string().min(1),
        regulated: z.boolean(),
        sources: z
          .array(
            z.object({
              name: z.string().regex(/^[a-z][a-z0-9_]{1,40}$/),
              lane: Lane,
              reuse_allowed: z.boolean(),
            }),
          )
          .min(1),
      }),
    )
    .min(1),
  cost_model: z.object({
    model_gbp_per_customer: z.number().nonnegative(),
    hosting_gbp_per_customer_year: z.number().nonnegative(),
    third_party_gbp_per_customer_year: z.number().nonnegative(),
    owner_minutes_per_customer: z.number().nonnegative(),
  }),
  test_defaults: z.object({
    sample_size: z.number().int().positive(),
    time_cap_days: z.number().int().positive(),
    budget_gbp: z.number().positive(),
    next_budget_step_gbp: z.number().nonnegative(),
  }),
  weekly_send_capacity_assumed: z.number().int().positive(),
  default_kill_criteria: z.array(KillCriterionCfg).min(1),
});
export type IdeasConfig = z.infer<typeof IdeasConfig>;
export function loadIdeasConfig(raw: unknown = ideasJson): IdeasConfig {
  return IdeasConfig.parse(raw);
}

export { BUILT_IN_LAYOUTS, loadLayout } from "./layouts/index.ts";

// ---- v4 (PLAN.md §2): the source registry, the industry list and the routes/channels.

export const SourcesConfig = z
  .strictObject({
    _note: z.string().optional(),
    version: z.number().int().positive(),
    sources: z.array(SourceDefinition).min(1),
  })
  .superRefine((c, ctx) => {
    const seen = new Set<string>();
    for (const s of c.sources) {
      if (seen.has(s.source_id))
        ctx.addIssue({
          code: "custom",
          message: `duplicate source ${s.source_id}`,
          path: ["sources"],
        });
      seen.add(s.source_id);
    }
  });
export type SourcesConfig = z.infer<typeof SourcesConfig>;

export function loadSourcesConfig(raw: unknown = sourcesJson): SourcesConfig {
  return SourcesConfig.parse(raw);
}

/**
 * The outbound overhaul's offers (PLAN-outbound.md §8). Refused when an offer is fulfilment-ready
 * without a capacity, or when a trigger names no known signal (checked against the opportunity
 * engine's signal ids by the caller that scores them, Phase 5).
 */
export function loadOffersConfig(raw: unknown = offersJson): OffersConfig {
  return OffersConfig.parse(raw);
}

// ---- Integrations I1 (brain/build-reports/integrations-plan.md §3.2): the only outside tools agents reach.

const LANE_ORDER = { open: 0, paid_own_use: 1, licensed: 2 } as const;
const KEY_NAME = z.string().regex(/^[A-Z][A-Z0-9_]{2,63}$/);
const SHA256 = z.string().regex(/^[0-9a-f]{64}$/);

/**
 * One argument a caller may pass to an integration tool (integrations I2). Anything not declared is
 * refused, so a caller can't raise the cost of a call (more results, more pages) or ask for personal
 * data (a refused pattern), whatever the server itself would accept.
 */
const RegexSource = z.string().refine((r) => {
  try {
    new RegExp(r, "i");
    return true;
  } catch {
    return false;
  }
}, "not a valid regular expression");
export const IntegrationArg = z.discriminatedUnion("type", [
  z.strictObject({
    type: z.literal("string"),
    required: z.boolean(),
    max_length: z.number().int().positive(),
    /** Case-insensitive patterns that refuse the call (e.g. a people search). */
    refuse_patterns: z.array(RegexSource).default([]),
    /** When set, the value must be one of these (exact match). */
    enum: z.array(z.string().min(1)).min(1).optional(),
  }),
  z.strictObject({
    type: z.literal("integer"),
    required: z.boolean(),
    min: z.number().int(),
    max: z.number().int(),
  }),
  z.strictObject({
    type: z.literal("string_array"),
    required: z.boolean(),
    max_items: z.number().int().positive(),
    item_max_length: z.number().int().positive(),
    /** Every item must match (case-insensitive), e.g. https only. */
    item_pattern: RegexSource.optional(),
    refuse_patterns: z.array(RegexSource).default([]),
  }),
  z.strictObject({
    type: z.literal("object"),
    required: z.boolean(),
    max_keys: z.number().int().positive(),
  }),
  /** A list of small objects with fixed text keys, e.g. MapsData's cities: [{city, state}]. */
  z.strictObject({
    type: z.literal("object_array"),
    required: z.boolean(),
    max_items: z.number().int().positive(),
    /** Every allowed key and its maximum length; every key is required in each item. */
    item_keys: z.record(z.string().regex(/^[A-Za-z_][A-Za-z0-9_]*$/), z.number().int().positive()),
  }),
]);
export type IntegrationArg = z.infer<typeof IntegrationArg>;

export const IntegrationTool = z
  .strictObject({
    /** The tool's name on the server. */
    remote_tool: z.string().regex(/^[A-Za-z0-9_./-]{1,100}$/),
    /** OUR registry name (what playbooks, graphs and the planner see). */
    name: z.string().regex(/^[a-z][a-z0-9_]{2,63}$/),
    /** OUR description; the server's own description is never shown to anyone. */
    description: z.string().min(10).max(400),
    allowed_lanes: z.array(Lane).min(1),
    allowed_roles: z.array(Role).min(1),
    external: z.boolean(),
    spends: z.boolean(),
    rate_limit_per_min: z.number().int().positive(),
    cost_gbp_per_call: z.number().min(0),
    max_cost_gbp: z.number().positive().optional(),
    /** Fixed arguments set by our code, never by the caller (e.g. which Apify Actor runs). */
    fixed_args: z.record(z.string(), z.json()).optional(),
    /**
     * For a variable-cost tool: the argument (dot path) that carries the provider's OWN per-run cap, e.g.
     * Apify's `callOptions.maxTotalChargeUsd`. Our code fills it from `max_cost_gbp`, converted to USD and
     * rounded down to the cent, so the provider enforces the cap too. The caller can never set it.
     */
    max_charge_arg: z
      .string()
      .regex(/^[A-Za-z_][A-Za-z0-9_]*(\.[A-Za-z_][A-Za-z0-9_]*)*$/)
      .optional(),
    /** SHA-256 of the tool's input schema (canonical JSON). Null: not pinned yet, so dry runs only. */
    schema_sha256: SHA256.nullable(),
    /** The arguments a caller may pass (anything else is refused). */
    args: z.record(z.string().regex(/^[A-Za-z_][A-Za-z0-9_]*$/), IntegrationArg),
    /**
     * How the server's response is read: `json` as it comes, or a named parser in
     * packages/infra/src/integration-parsers.ts (which also drops personal fields). A response the
     * parser can't read pauses the source (format drift).
     */
    response: z.enum([
      "json",
      "exa_search_text",
      "exa_fetch_text",
      "treg_scrape_plan",
      "treg_scrape_job",
      "treg_signed_url",
      "treg_people_email",
      "treg_people_search",
      "neverbounce_check",
    ]),
    /**
     * How the provider is held to `max_cost_gbp` too (outbound overhaul, PLAN-outbound.md §0):
     * - `arg`: our code fills `max_charge_arg` (Apify's maxTotalChargeUsd);
     * - `header`: our code sends the server's `cap_header` (treg's X-Treg-Route-Max-Cost);
     * - `fixed_price`: one call has one known price (`cost_gbp_per_call`), so the maximum is that price.
     * Defaults to `arg` when `max_charge_arg` is set.
     */
    provider_cap: z.enum(["arg", "header", "fixed_price"]).optional(),
    /**
     * The outbound hard gate (PLAN-outbound.md §7): the per-business action this tool performs. The
     * registry refuses it unless the business (named in the call's context) holds an approved
     * campaign allocation whose state allows the action.
     */
    requires_allocation: z
      .enum(["enrich", "report", "verify_email", "contacts_find", "write", "letter", "send"])
      .optional(),
    /** REST tools: the HTTP method and where the caller's (and fixed) arguments go. */
    http: z
      .strictObject({ method: z.enum(["GET", "POST"]), args_in: z.enum(["query", "body"]) })
      .optional(),
    /** Request headers our code sets on every call (e.g. treg's X-Treg-Route-Domain-Match: strict). */
    fixed_headers: z
      .record(z.string().regex(/^[A-Za-z][A-Za-z0-9-]{1,63}$/), z.string())
      .optional(),
    /**
     * `source`: served from the fetch cache within the source's freshness (the default). `never`: always
     * a live call (a job's status while polling); the response is still recorded.
     */
    cache: z.enum(["source", "never"]).default("source"),
    _cost_note: z.string().optional(),
    _args_note: z.string().optional(),
  })
  .refine((t) => !t.spends || t.max_cost_gbp !== undefined, {
    message:
      "a tool that spends money needs max_cost_gbp: the most one call can cost (every paid call is reserved and effect-recorded)",
    path: ["max_cost_gbp"],
  })
  .refine(
    (t) =>
      t.provider_cap !== "fixed_price" ||
      (t.cost_gbp_per_call > 0 &&
        t.max_cost_gbp !== undefined &&
        t.cost_gbp_per_call <= t.max_cost_gbp),
    {
      message: "a fixed-price tool needs a price no higher than its max_cost_gbp",
      path: ["cost_gbp_per_call"],
    },
  );
export type IntegrationTool = z.infer<typeof IntegrationTool>;

export const IntegrationServer = z.strictObject({
  server: z.string().regex(/^[a-z][a-z0-9_]{1,31}$/),
  transport: z.enum(["mcp", "rest"]),
  url: z.url().refine((u) => u.startsWith("https://"), "integration URLs must be https"),
  /**
   * How the key is sent: in a header (`prefix` goes before the value: "Bearer " or ""), or, only where the
   * provider allows nothing else (NeverBounce), as a query parameter. A query key is added to the URL
   * inside the port only: the URL with the key is never returned, logged, cached or put in an error.
   */
  auth: z.union([
    z.strictObject({
      header: z.string().regex(/^[A-Za-z][A-Za-z0-9-]{1,63}$/),
      key: KEY_NAME,
      prefix: z.string().max(20),
    }),
    z.strictObject({
      query_param: z.string().regex(/^[A-Za-z_][A-Za-z0-9_]{0,31}$/),
      key: KEY_NAME,
    }),
  ]),
  /** REST: the header that carries our per-call cost cap in USD (treg: X-Treg-Route-Max-Cost). */
  cap_header: z
    .string()
    .regex(/^[A-Za-z][A-Za-z0-9-]{1,63}$/)
    .optional(),
  /** REST: the header that makes a retried call a replay, not a second call (treg: Idempotency-Key). */
  idempotency_header: z
    .string()
    .regex(/^[A-Za-z][A-Za-z0-9-]{1,63}$/)
    .optional(),
  /**
   * Where each tool's input schema is read for pinning: the MCP tool list, treg's public catalog
   * (`GET /catalog/endpoints/<id>`, the endpoint's `input`), or `none` (the provider publishes no
   * machine-readable schema: NeverBounce). With `none` no pin is possible, so the strict response parser
   * is the drift guard, and the loader requires `_schema_note` saying so.
   */
  schema_source: z.enum(["mcp", "treg_catalog", "none"]).optional(),
  _schema_note: z.string().optional(),
  /** How the server is told which tools to offer (built from OUR list, belt and braces). */
  tool_selection: z.discriminatedUnion("kind", [
    z.strictObject({ kind: z.literal("query"), param: z.string().min(1) }),
    z.strictObject({ kind: z.literal("header"), name: z.string().min(1) }),
    z.strictObject({ kind: z.literal("none") }),
  ]),
  extra_headers: z.record(z.string(), z.string()),
  /** The registered source every call is cached and drift-checked under (null: no tools yet). */
  source_id: z.string().nullable(),
  docs_url: z.url(),
  docs_checked_at: z.iso.date(),
  /** Remote tools that must never be allowed, whatever the list below says. */
  never_allow: z.array(z.string()),
  _never_allow_note: z.string().optional(),
  tools: z.array(IntegrationTool),
});
export type IntegrationServer = z.infer<typeof IntegrationServer>;

export const IntegrationsConfig = z.strictObject({
  _note: z.string().optional(),
  version: z.number().int().positive(),
  defaults: z.strictObject({
    timeout_ms: z.number().int().min(1000).max(120_000),
    max_bytes: z
      .number()
      .int()
      .min(1024)
      .max(10 * 1024 * 1024),
    schema_cache_minutes: z.number().int().min(0).max(60),
  }),
  servers: z.array(IntegrationServer),
});
export type IntegrationsConfig = z.infer<typeof IntegrationsConfig>;

/**
 * Loads and cross-checks the integrations config. Refuses (throws) when:
 * - a registry name repeats, or a server name repeats;
 * - a tool is on its server's `never_allow` list;
 * - a key isn't in the key catalogue (`keys.json`), or a source isn't in `sources.json`;
 * - a server with tools has no source, or a tool allows a lane LESS restrictive than its source's lane
 *   (paid data can't flow into an open-lane task);
 * - an external or customer tool allows a lane the contract forbids (checked again at registration).
 */
export function loadIntegrationsConfig(
  raw: unknown = integrationsJson,
  keys: KeysConfig = loadKeysConfig(),
  sources: SourcesConfig = loadSourcesConfig(),
): IntegrationsConfig {
  const c = IntegrationsConfig.parse(raw);
  const problems: string[] = [];
  const names = new Set<string>();
  const servers = new Set<string>();
  const keyNames = new Set(keys.keys.map((k) => k.name));
  const srcs = new Map(sources.sources.map((s) => [s.source_id, s]));
  for (const sv of c.servers) {
    if (servers.has(sv.server)) problems.push(`server ${sv.server} is listed twice`);
    servers.add(sv.server);
    if (!keyNames.has(sv.auth.key))
      problems.push(`${sv.server}: key ${sv.auth.key} isn't in keys.json`);
    if (sv.tools.length && !sv.source_id) problems.push(`${sv.server}: tools need a source_id`);
    const schemaSource = sv.schema_source ?? (sv.transport === "mcp" ? "mcp" : undefined);
    if (!schemaSource) problems.push(`${sv.server}: a REST server needs a schema_source`);
    if (schemaSource === "mcp" && sv.transport !== "mcp")
      problems.push(`${sv.server}: schema_source mcp is for MCP servers`);
    if (schemaSource === "none" && !sv._schema_note)
      problems.push(`${sv.server}: schema_source none needs a _schema_note saying why`);
    if (sv.transport === "mcp" && "query_param" in sv.auth)
      problems.push(`${sv.server}: an MCP server takes its key in a header`);
    const src = sv.source_id ? srcs.get(sv.source_id) : undefined;
    if (sv.source_id && !src)
      problems.push(`${sv.server}: source ${sv.source_id} isn't in sources.json`);
    for (const t of sv.tools) {
      if (names.has(t.name)) problems.push(`tool name ${t.name} is used twice`);
      names.add(t.name);
      if (sv.never_allow.includes(t.remote_tool))
        problems.push(`${sv.server}.${t.remote_tool} is on the never-allow list`);
      if (src)
        for (const l of t.allowed_lanes)
          if (LANE_ORDER[l] < LANE_ORDER[src.lane])
            problems.push(
              `${t.name}: lane ${l} is less restrictive than source ${src.source_id} (${src.lane})`,
            );
      if (t.external && t.allowed_roles.some((r) => r !== "operator"))
        problems.push(`${t.name}: only the operator role may call an external tool`);
      const cap = t.provider_cap ?? (t.max_charge_arg ? "arg" : undefined);
      if (t.max_cost_gbp !== undefined && !cap)
        problems.push(
          `${t.name}: a variable-cost tool must pass its cap to the provider too (max_charge_arg, or provider_cap header/fixed_price)`,
        );
      if (cap === "arg" && !t.max_charge_arg)
        problems.push(`${t.name}: provider_cap arg needs max_charge_arg`);
      if (cap === "header" && !sv.cap_header)
        problems.push(`${t.name}: provider_cap header needs the server's cap_header`);
      if (cap !== "arg" && t.max_charge_arg)
        problems.push(`${t.name}: max_charge_arg is only for provider_cap arg`);
      if (t.max_charge_arg && t.max_cost_gbp === undefined)
        problems.push(`${t.name}: max_charge_arg needs a max_cost_gbp to convert`);
      if (sv.transport === "rest" && !t.http)
        problems.push(`${t.name}: a REST tool needs http (method and where its arguments go)`);
      if (sv.transport === "mcp" && t.http) problems.push(`${t.name}: http is for REST tools only`);
      if (schemaSource === "none" && t.schema_sha256 !== null)
        problems.push(`${t.name}: ${sv.server} has no schema to pin (schema_source none)`);
      for (const h of Object.keys(t.fixed_headers ?? {}))
        if (
          [sv.cap_header, sv.idempotency_header, "header" in sv.auth ? sv.auth.header : undefined]
            .filter((x): x is string => !!x)
            .some((x) => x.toLowerCase() === h.toLowerCase())
        )
          problems.push(`${t.name}: fixed header ${h} is set by our code`);
      for (const k of Object.keys(t.fixed_args ?? {}))
        if (k in t.args) problems.push(`${t.name}: ${k} is both fixed and open to the caller`);
      if (t.max_charge_arg && (t.max_charge_arg.split(".")[0] ?? "") in t.args)
        problems.push(`${t.name}: the caller could reach ${t.max_charge_arg}`);
    }
  }
  if (problems.length) throw new Error(`integrations.json refused: ${problems.join("; ")}`);
  return c;
}

// ---- v4 Phase 3: Smartlead (the email provider). Tracking off and one step only, checked on load.

export const SmartleadConfig = z
  .strictObject({
    _note: z.string().optional(),
    base_url: z.url().refine((u) => u.startsWith("https://"), "https only"),
    timeout_ms: z.number().int().min(1000).max(120_000),
    campaign_template: z.strictObject({
      sequence_steps: z.number().int(),
      subject_field: z.string().regex(/^[a-z_]{1,40}$/),
      body_field: z.string().regex(/^[a-z_]{1,40}$/),
      track_settings: z.array(z.string()),
      stop_lead_settings: z.literal("REPLY_TO_AN_EMAIL"),
      send_as_plain_text: z.literal(true),
      unsubscribe_text: z.string().min(10),
    }),
    webhook: z.strictObject({
      events: z
        .array(z.enum(["EMAIL_SENT", "EMAIL_REPLY", "EMAIL_BOUNCE", "LEAD_UNSUBSCRIBED"]))
        .min(1),
      tolerance_seconds: z.number().int().min(30).max(900),
      /** Review fix 9: deliveries larger than this are refused (413) before anything else is read. */
      max_body_bytes: z
        .number()
        .int()
        .min(1024)
        .max(5 * 1024 * 1024),
    }),
    bounce_breaker_window_hours: z.number().int().positive(),
  })
  .superRefine((c, ctx) => {
    if (c.campaign_template.sequence_steps !== 1)
      ctx.addIssue({
        code: "custom",
        path: ["campaign_template", "sequence_steps"],
        message:
          "one step only: a sequence would send follow-ups that skip suppression, cooldown and breakers",
      });
    for (const flag of SMARTLEAD_TRACKING_OFF)
      if (!c.campaign_template.track_settings.includes(flag))
        ctx.addIssue({
          code: "custom",
          path: ["campaign_template", "track_settings"],
          message: `${flag} is required: open and click tracking stay off (PECR)`,
        });
  });
export type SmartleadConfig = z.infer<typeof SmartleadConfig>;
/** The two settings that turn Smartlead's open and click tracking off (Archie, 2026-12-01). */
export const SMARTLEAD_TRACKING_OFF = ["DONT_TRACK_EMAIL_OPEN", "DONT_TRACK_LINK_CLICK"] as const;
export function loadSmartleadConfig(raw: unknown = smartleadJson): SmartleadConfig {
  return SmartleadConfig.parse(raw);
}

export function loadIndustriesConfig(raw: unknown = industriesJson): IndustriesConfig {
  const { _note, ...rest } = raw as Record<string, unknown>;
  return IndustriesConfig.parse(rest);
}

export function loadPortfolioConfig(raw: unknown = portfolioJson): PortfolioConfig {
  const { _note, ...rest } = raw as Record<string, unknown>;
  return PortfolioConfig.parse(rest);
}

// ---- v4 Phase 2: guardrails (read by agents, never written by them).
const withoutNote = (raw: unknown) => {
  const { _note, ...rest } = raw as Record<string, unknown>;
  return rest;
};
/** v4 Phase 4: the stage-exit diagnosis thresholds (PLAN.md §5.4). */
export const LifecycleConfig = z.strictObject({
  insufficient_data: z.strictObject({
    min_delivered: z.number().int().positive(),
    extend_cap_share: z.number().min(0).max(1),
  }),
  wrong_channel: z.strictObject({
    evidence_min: z.number().min(0).max(1),
    below_benchmark_share: z.number().min(0).max(1),
  }),
  weak_offer: z.strictObject({
    positive_to_paid_max: z.number().min(0).max(1),
    not_now_or_price_share_min: z.number().min(0).max(1),
  }),
  cost_to_serve: z.strictObject({ max_share_of_revenue: z.number().min(0).max(1) }),
  channel_benchmarks: z.record(
    z.string(),
    z.strictObject({ reply_rate: z.number().min(0).max(1), assumed: z.boolean() }),
  ),
  next_channel: z.record(z.string(), z.string()),
});
export type LifecycleConfig = z.infer<typeof LifecycleConfig>;
export function loadLifecycleConfig(raw: unknown = lifecycleJson): LifecycleConfig {
  return LifecycleConfig.parse(withoutNote(raw));
}

/** v4 Phase 4b: the offer wording write_message gets for each offer arm (Archie's copy). */
export const OfferCopyConfig = z.strictObject({
  offers: z.record(
    z.string().min(1),
    z.strictObject({
      offer: z.string().min(10).max(500),
      template: z.string().min(10).max(500),
      /** True until Archie has reviewed the wording (rule 23: assumed stays assumed). */
      assumed: z.boolean(),
    }),
  ),
  /**
   * The reply to an interested answer, per offer (Archie, 2026-12-04). `{checkout_link}` is replaced by
   * the checkout link, which is made only when Archie approves the card.
   */
  replies: z.record(
    z.string().min(1),
    z.strictObject({
      body: z
        .string()
        .min(10)
        .max(1000)
        .refine(
          (b) => b.split("{checkout_link}").length === 2,
          "needs {checkout_link} exactly once",
        ),
      assumed: z.boolean(),
    }),
  ),
});
export type OfferCopyConfig = z.infer<typeof OfferCopyConfig>;
export function loadOfferCopyConfig(raw: unknown = offerCopyJson): OfferCopyConfig {
  return OfferCopyConfig.parse(withoutNote(raw));
}

/**
 * How payments link to opportunities (`sales-link.json`): each route's rails and checkout, the
 * attribution window, and which x402 endpoints (if any) sell for an opportunity.
 */
export const SalesLinkConfig = z.strictObject({
  attribution_window_days: z.number().int().min(1).max(365),
  offer_link_ttl_days: z.number().int().min(1).max(90),
  /** Requests per visitor IP on the public checkout pages (Workers Rate Limiting: period 10 or 60). */
  public_rate_limit: z.strictObject({
    _why: z.string().optional(),
    limit: z.number().int().min(1).max(1000),
    period_s: z.union([z.literal(10), z.literal(60)]),
  }),
  routes: z.record(
    z.string().min(1),
    z.strictObject({
      rails: z.array(z.enum(["stripe", "x402"])).min(1),
      /** How a buyer reaches checkout; a route is linked only after a test payment came through it. */
      checkout: z.enum(["offer_link", "x402_endpoint"]),
      product: z.string().min(1),
    }),
  ),
  x402_endpoints: z.record(
    z.string().min(1),
    z.strictObject({ opportunity_id: z.string().min(1), version: z.number().int().min(1) }),
  ),
});
export type SalesLinkConfig = z.infer<typeof SalesLinkConfig>;
export function loadSalesLinkConfig(raw: unknown = salesLinkJson): SalesLinkConfig {
  return SalesLinkConfig.parse(withoutNote(raw));
}

/**
 * v4 Phase 4: opportunity #1's config (PLAN.md §4). Parsed by the contract; the opportunity compiler does
 * the cross-field checks. The raw object (without its note) is what gets hashed and signed.
 */
export function rawOpportunity1(raw: unknown = opportunity1Json): Record<string, unknown> {
  return withoutNote(raw);
}
export function loadOpportunity1(raw: unknown = opportunity1Json): OpportunityConfig {
  return OpportunityConfig.parse(withoutNote(raw));
}
/**
 * Outbound Phase 5: opportunity #1 version 2, fed by the signal origin and selling web_build under uk@2.
 * A new contract: Archie signs it on its own card; version 1 stays as signed.
 */
export function rawOpportunity1Signal(
  raw: unknown = opportunity1SignalJson,
): Record<string, unknown> {
  return withoutNote(raw);
}
export function loadMarketPacksConfig(raw: unknown = marketPacksJson): MarketPacksConfig {
  return MarketPacksConfig.parse(withoutNote(raw));
}
export function loadGuardrailsConfig(raw: unknown = guardrailsJson): GuardrailsConfig {
  return GuardrailsConfig.parse(withoutNote(raw));
}

// ---- v4 Phase 5: margin tracking, allocators and the autonomy ladder (PLAN.md §5).
export const COST_KINDS = ["acquisition", "serve", "build", "overhead"] as const;
export type CostKind = (typeof COST_KINDS)[number];
const CostKindRule = z.strictObject({
  when: z
    .strictObject({
      mode: z.array(z.string().min(1)).min(1).optional(),
      playbook: z.array(z.string().min(1)).min(1).optional(),
      node: z.array(z.string().min(1)).min(1).optional(),
    })
    .refine((w) => Object.keys(w).length > 0, "a rule must match on something"),
  kind: z.enum(COST_KINDS),
});
export const AllocatorConfig = z.strictObject({
  version: z.number().int().positive(),
  cost_kinds: z.strictObject({
    _why: z.string().min(1),
    rules: z.array(CostKindRule).min(1),
    default: z.enum(COST_KINDS),
  }),
  bandit: z.strictObject({
    _why: z.string().min(1),
    floor_share: z.number().min(0).max(1),
    floor_until_sends: z.number().int().min(0),
    prior: z.strictObject({
      alpha: z.number().positive(),
      beta: z.number().positive(),
      assumed: z.boolean(),
    }),
  }),
  ranking: z.strictObject({
    _why: z.string().min(1),
    reuse_bonus_cap: z.number().min(0),
    prior: z.strictObject({
      alpha: z.number().positive(),
      beta: z.number().positive(),
      assumed: z.boolean(),
    }),
    reuse_cost_gbp: z
      .object({ assumed: z.boolean() })
      .catchall(z.union([z.number().min(0), z.boolean()])),
  }),
  portfolio: z.strictObject({
    _why: z.string().min(1),
    bucket_shares: z
      .strictObject({
        exploit: z.number().min(0).max(1),
        adjacent: z.number().min(0).max(1),
        explore: z.number().min(0).max(1),
      })
      .refine((b) => Math.abs(b.exploit + b.adjacent + b.explore - 1) < 1e-9, "shares sum to 1"),
    _moot: z.string().min(1).optional(),
    max_share: z.number().gt(0).max(1),
    stage_floor_gbp: z.number().min(0),
    weekly_total_gbp: z.number().min(0),
    assumed: z.boolean(),
    /** Archie (2026-12-04): advice only until at least two real opportunities have real revenue. */
    applied_after_revenue_opportunities: z.number().int().min(2),
  }),
  autonomy: z.strictObject({
    _why: z.string().min(1),
    climbing_nodes: z.array(z.string().min(1)).min(1),
    start_rung: z.enum(["R0", "D1"]),
    // Archie's lock on the middle rung (2026-12-04), enforced here so the config can only tighten it:
    // ≥ 50 real sends, ≤ 10% of his approvals edited, and zero comply, verify or complaint breaches.
    promote_s2: z.strictObject({
      min_real_sends: z.number().int().min(50),
      edit_rate_max: z.number().min(0).max(0.1),
      approve_without_edit_min: z.number().min(0).max(1),
      max_comply_blocks: z.literal(0),
      max_verify_failures: z.literal(0),
      max_complaints: z.literal(0),
    }),
    /** After-the-fact review at S2: this share of sends (seeded by touch) goes on a sample card. */
    spot_check: z.strictObject({ share: z.number().min(0.2).max(1) }),
    promote_v3: z.strictObject({
      min_sends: z.number().int().min(1),
      bounce_max: z.number().min(0).max(1),
      complaint_max: z.number().min(0).max(1),
      sample_approval_min: z.number().min(0).max(1),
      positive_rate_min: z.number().min(0).max(1),
      days_at_s2: z.number().int().min(0),
    }),
    demote: z.strictObject({
      verifier_last_n: z.number().int().min(1),
      verifier_pass_min: z.number().min(0).max(1),
      sample_approval_min: z.number().min(0).max(1),
      bounce_max: z.number().min(0).max(1),
      complaint_max: z.number().min(0).max(1),
      compliance_blocks_max: z.number().int().min(0),
    }),
  }),
});
export type AllocatorConfig = z.infer<typeof AllocatorConfig>;
export function loadAllocatorConfig(raw: unknown = allocatorJson): AllocatorConfig {
  return AllocatorConfig.parse(withoutNote(raw));
}

/**
 * The cost kind of one cost event, from `allocator.json` (first matching rule wins). Deterministic: the
 * same event always gets the same kind. A node id matches with or without its version (`send@1`).
 */
export function classifyCost(
  e: { mode?: string | null; playbook?: string | null; node_id?: string | null },
  cfg: AllocatorConfig = loadAllocatorConfig(),
): CostKind {
  const node = e.node_id ? e.node_id.replace(/@\d+$/, "") : null;
  for (const r of cfg.cost_kinds.rules) {
    const w = r.when;
    if (w.mode && !(e.mode && w.mode.includes(e.mode))) continue;
    if (w.playbook && !(e.playbook && w.playbook.includes(e.playbook))) continue;
    if (w.node && !(node && w.node.includes(node))) continue;
    return r.kind;
  }
  return cfg.cost_kinds.default;
}

/** A cost event with its kind filled in (a kind the writer already set is kept). */
export function tagCost<
  T extends { mode?: string | null; playbook?: string | null; node_id?: string | null },
>(e: T & { cost_kind?: CostKind | null }, cfg?: AllocatorConfig): T & { cost_kind: CostKind } {
  const out = { ...e, cost_kind: e.cost_kind ?? classifyCost(e, cfg) };
  // Core build Phase 2: a cost event says which named agent and which provider it was for. Writers
  // that know set them; the rest are filled here (the ticket is filled by storage from the task).
  if ("category" in e) {
    const c = e as unknown as { category: string; unit?: string; agent?: string | null };
    const x = out as unknown as { agent: string | null; provider: string | null };
    x.agent =
      c.agent ?? (e.playbook ? (agentForPlaybook(cachedAgents(), e.playbook)?.id ?? null) : null);
    x.provider =
      (e as { provider?: string | null }).provider ?? defaultProvider(c.category, c.unit);
  }
  return out;
}

let agentsCache: AgentsConfig | null = null;
const cachedAgents = () => {
  agentsCache ??= loadAgentsConfig();
  return agentsCache;
};

/** Who was paid, when the writer didn't say: by the event's category and unit. */
export function defaultProvider(category: string, unit = ""): string {
  if (category === "infra") return "cloudflare";
  if (category === "model")
    return /claude/.test(unit)
      ? "anthropic"
      : /gemini/.test(unit)
        ? "google"
        : /fake/.test(unit)
          ? "fake"
          : "other";
  if (category === "third_party") {
    if (unit.startsWith("source_call:")) return unit.slice("source_call:".length) || "other";
    if (unit.startsWith("letter:")) return "print_post";
    return "other";
  }
  return "internal";
}

export * from "./golive.ts";
export * from "./london.ts";
export * from "./os.ts";
export * from "./outbound.ts";
export * from "./retention.ts";
