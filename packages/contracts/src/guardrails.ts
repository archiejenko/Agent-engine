import { z } from "zod";
import { Market, Region } from "./vault.ts";

/**
 * v4 Phase 2 (PLAN.md §6): market compliance packs, guardrail thresholds and breakers. All of it is config
 * (`packages/config/src/{market-packs,guardrails}.json`) that agents can read and never write.
 */

/** The registered, deterministic compliance checks (packages/guardrails/src/comply.ts). */
export const CheckFn = z.enum([
  "suppression_clear",
  "lane_allows_outreach",
  "channel_allowed",
  "contact_source_registered",
  "truthful_labelling",
  "uk_recipient_type_known",
  "uk_corporate_subscriber_only",
  "uk_corporate_evidence",
  "uk_sender_identified",
  "uk_trading_disclosures",
  "opt_out_present",
  "uk_cooldown",
  "us_postal_address",
  "us_header_accurate",
  "us_subject_not_deceptive",
  "us_ad_identified",
  // Outbound Phase 5 (PLAN-outbound.md §6): uk@2 / us@2
  "free_mail_blocked",
  "named_email_corporate",
  "named_person_verified",
  "email_verification_ok",
  // Decisions D10 / D11 (Archie, 2026-12-07): uk@3 / us@3
  "business_controlled_domain",
  "free_mail_published_only",
  "named_person_switch",
  "us_named_contact",
]);
export type CheckFn = z.infer<typeof CheckFn>;

export const ComplianceRuleDef = z.strictObject({
  rule_id: z.string().regex(/^[a-z][a-z0-9_.]{2,63}$/),
  version: z.number().int().positive(),
  market: Market,
  region: Region.nullable(),
  channel_id: z.string().min(1),
  check_fn: CheckFn,
  params: z.record(z.string(), z.unknown()),
  /** Plain-English statement of the rule, as approved in PLAN.md §6.2. */
  summary: z.string().min(1),
  /** The guidance the rule implements. */
  source_url: z.url(),
  /**
   * Whether the wording was checked against that page. False until it is: the build session couldn't
   * reach ftc.gov or ico.org.uk (2026-11-28). The legal check is cutover Stage 0, before any real send.
   */
  checked_against_source: z.boolean(),
  checked_at: z.iso.date().nullable(),
  effective_from: z.iso.date(),
});
export type ComplianceRuleDef = z.infer<typeof ComplianceRuleDef>;

const HHMM = z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/);

export const MarketPack = z.strictObject({
  pack_id: z.string().regex(/^[a-z]{2}(-[a-z]{2})?$/),
  version: z.number().int().positive(),
  market: Market,
  region: Region.nullable(),
  sources: z.array(z.string().min(1)),
  compliance_rule_ids: z.array(z.string().min(1)).min(1),
  send_windows: z.strictObject({
    timezone: z.string().min(1),
    /** ISO weekdays, 1 = Monday. */
    days: z.array(z.number().int().min(1).max(7)).min(1),
    start: HHMM,
    end: HHMM,
  }),
  sending_domains: z.array(z.string().min(1)),
  locale: z.enum(["en-GB", "en-US"]),
  currency: z.enum(["GBP", "USD"]),
  status: z.enum(["draft", "tested", "active"]),
});
export type MarketPack = z.infer<typeof MarketPack>;

export const MarketPacksConfig = z
  .strictObject({
    version: z.number().int().positive(),
    rules: z.array(ComplianceRuleDef).min(1),
    packs: z.array(MarketPack).min(1),
  })
  .superRefine((c, ctx) => {
    const ids = new Set(c.rules.map((r) => r.rule_id));
    if (ids.size !== c.rules.length)
      ctx.addIssue({ code: "custom", message: "duplicate rule_id", path: ["rules"] });
    for (const p of c.packs) {
      for (const id of p.compliance_rule_ids) {
        const r = c.rules.find((x) => x.rule_id === id);
        if (!r)
          ctx.addIssue({
            code: "custom",
            message: `${p.pack_id}: unknown rule ${id}`,
            path: ["packs"],
          });
        else if (r.market !== p.market)
          ctx.addIssue({
            code: "custom",
            message: `${p.pack_id}: rule ${id} is for ${r.market}`,
            path: ["packs"],
          });
      }
      // Every pack carries the shared floor: suppression, lane, channel, source and truthful labelling.
      for (const must of [
        "suppression_clear",
        "lane_allows_outreach",
        "channel_allowed",
        "contact_source_registered",
        "truthful_labelling",
        "opt_out_present",
      ] as const)
        if (
          !p.compliance_rule_ids.some(
            (id) => c.rules.find((r) => r.rule_id === id)?.check_fn === must,
          )
        )
          ctx.addIssue({
            code: "custom",
            message: `${p.pack_id} lacks the ${must} check every pack must have`,
            path: ["packs"],
          });
    }
  });
export type MarketPacksConfig = z.infer<typeof MarketPacksConfig>;

export const BreakerKind = z.enum([
  "bounce_spike",
  "complaint_rate",
  "opt_out_spike",
  "spend_overrun",
  "schema_drift",
  "verifier_collapse",
  "inbox_daily_limit",
]);
export type BreakerKind = z.infer<typeof BreakerKind>;

const Rate = z.number().min(0).max(1);

export const GuardrailsConfig = z.strictObject({
  version: z.number().int().positive(),
  cooldown_days: z.number().int().positive(),
  warmup: z.strictObject({
    start_per_day: z.number().int().positive(),
    double_every_days: z.number().int().positive(),
    max_per_day: z.number().int().positive(),
    /** Doubling only while the inbox's 7-day rates stay under these. */
    healthy_bounce_max: Rate,
    healthy_complaint_max: Rate,
  }),
  breakers: z.strictObject({
    bounce_spike: z.strictObject({
      window_sends: z.number().int().positive(),
      max_rate: Rate,
      per_inbox_per_hour: z.number().int().positive(),
    }),
    complaint_rate: z.strictObject({ window_days: z.number().int().positive(), max_rate: Rate }),
    opt_out_spike: z.strictObject({ window_sends: z.number().int().positive(), max_rate: Rate }),
    spend_overrun: z.strictObject({ forecast_multiple: z.number().min(1) }),
    schema_drift: z.strictObject({ max_invalid_rate: Rate }),
    verifier_collapse: z.strictObject({ window: z.number().int().positive(), min_pass_rate: Rate }),
  }),
});
export type GuardrailsConfig = z.infer<typeof GuardrailsConfig>;
