import { z } from "zod";
import { Gbp, Lane } from "./common.ts";
import { ChannelId, RouteId } from "./portfolio.ts";
import { Market, marketRegion, Region } from "./vault.ts";

/**
 * The opportunity config (PLAN.md §4, v4 Phase 4): what Archie approves. Approving it is signing it (one
 * decision card, one `owner_approvals` row). Stored as JSON with its hash on every run; a changed config
 * is a new version (a new contract), never an edit.
 *
 * Shape only here. The rules that need more than one field (caps add up, rules parse, prices set before
 * `distribute`) are the opportunity compiler's (packages/opportunity/src/compile-config.ts).
 */
const Slug = (prefix: string) => z.string().regex(new RegExp(`^${prefix}[a-z0-9_]{1,80}$`));
const Rule = z.string().min(1).max(500);

/** A price arm: a monthly retainer value Archie sets. `null` (or assumed) blocks `distribute`. */
export const PriceArm = z.strictObject({
  arm: z.string().regex(/^P[0-9]{1,2}$/),
  monthly_gbp: Gbp.nullable(),
  /** Rule 23: a placeholder is labelled assumed and stops the opportunity before `distribute`. */
  assumed: z.boolean().default(false),
});
export type PriceArm = z.infer<typeof PriceArm>;

const StageCfg = z.strictObject({
  cap_gbp: Gbp,
  max_days: z.number().int().positive().max(365).optional(),
  units: z.record(z.string(), z.number().int().positive()).optional(),
  exit: z.strictObject({ pass: Rule, fail: Rule }).partial().optional(),
  cost_to_serve_max_gbp_per_month: Gbp.optional(),
});

export const OpportunityConfig = z
  .strictObject({
    opportunity_id: z.string().regex(/^opp_[a-z0-9_]{1,80}$/),
    version: z.number().int().positive(),
    problem: z.strictObject({
      problem_id: Slug("prb_"),
      evidence_fact_ids: z.array(z.string()).default([]),
    }),
    segment: z
      .strictObject({
        segment_id: Slug("seg_"),
        market: Market,
        region: Region.nullable(),
        filters: z.strictObject({
          lad_codes: z.array(z.string().regex(/^[EWSN]\d{8}$/)).min(1),
          staff_min: z.number().int().nonnegative(),
          staff_max: z.number().int().positive(),
          include_staff_unknown: z.boolean(),
          sic_exclude: z.array(z.string().regex(/^\d{5}$/)),
          company_types: z.array(z.enum(["ltd", "plc", "llp"])).min(1),
          /** PECR: only limited companies matched to Companies House (no sole traders or partnerships). */
          require_ch_match: z.literal(true),
        }),
      })
      .refine(marketRegion, { message: "region doesn't belong to market", path: ["region"] }),
    route: z.strictObject({
      route_id: RouteId,
      offer: z.strictObject({ setup_gbp: Gbp.nullable() }),
    }),
    channel: z.strictObject({
      channel_id: ChannelId,
      market_pack: z.string().regex(/^[a-z]{2}(-[a-z]{2})?@\d+$/),
    }),
    signals: z
      .array(
        z.strictObject({
          definition_id: z.string().regex(/^[a-z][a-z0-9_]*@\d+$/),
          min_confidence: z.number().min(0).max(1),
        }),
      )
      .min(1),
    arms: z.strictObject({
      signal: z.array(z.string().min(1)).min(1),
      offer: z.array(z.string().min(1)).min(1),
      region: z.array(z.string().min(1)).min(1),
      price: z.array(PriceArm).min(1),
    }),
    budget: z.strictObject({ total_gbp: Gbp, daily_max_gbp: Gbp }),
    stages: z.strictObject({
      smoke_test: StageCfg,
      build_minimum: StageCfg,
      distribute: StageCfg,
      serve: StageCfg,
    }),
    kill_rules: z.array(Rule),
    success: z.strictObject({ scale_when: Rule, target_margin_per_gbp: z.number().positive() }),
    /** Can't be raised by an agent: raising it is a new config version (a new contract). */
    autonomy_ceiling: z.enum(["research_only", "draft", "send_sample", "volume"]),
    lane: Lane,
    /** The asset kinds of PLAN.md §2 (the `assets` table). */
    assets_expected: z.array(
      z.enum([
        "source_connector",
        "template",
        "domain",
        "inbox",
        "endpoint",
        "page",
        "dataset",
        "prompt",
        "eval_set",
        "brief",
      ]),
    ),
    /**
     * Outbound overhaul (PLAN-outbound.md §5): which origin feeds it (icp | signal | local; never `lane`)
     * and which offer it sells. Absent on configs signed before the overhaul.
     */
    origin: z.enum(["icp", "signal", "local"]).optional(),
    offer_id: z.enum(["web_build", "marketing", "video", "reputation", "sales_systems"]).optional(),
    /** Tools the opportunity's graph may use beyond its templates (e.g. an Exa search). Empty for #1. */
    extra_tools: z.array(z.string().regex(/^[a-z][a-z0-9_]*$/)).default([]),
  })
  .superRefine((c, ctx) => {
    const arms = c.arms.price.map((p) => p.arm);
    if (new Set(arms).size !== arms.length)
      ctx.addIssue({ code: "custom", path: ["arms", "price"], message: "duplicate price arm" });
    const f = c.segment.filters;
    if (f.staff_min > f.staff_max)
      ctx.addIssue({
        code: "custom",
        path: ["segment", "filters"],
        message: "staff_min is above staff_max",
      });
  });
export type OpportunityConfig = z.infer<typeof OpportunityConfig>;
export type OpportunityConfigInput = z.input<typeof OpportunityConfig>;
