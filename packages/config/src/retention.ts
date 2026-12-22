import { z } from "zod";
import retentionJson from "./retention.json" with { type: "json" };

/**
 * The data retention job's periods (packages/infra/src/retention.ts). Config chooses periods only: which
 * tables and columns are wiped is fixed in packages/storage/src/retention.ts.
 */
const Days = z.number().int().min(1).max(3650);
/** Tables the job must never touch, whatever else this file says (Archie, 2026-12-22). */
export const RETENTION_PROTECTED = [
  "suppressions",
  "claims",
  "claim_observations",
  "claim_supersessions",
  "claim_rejections",
  "verified_facts",
  "verified_fact_versions",
] as const;

export const RetentionConfig = z
  .object({
    periods_assumed: z.boolean(),
    run_hour_utc: z.number().int().min(0).max(23),
    batch_size: z.number().int().min(1).max(1000),
    max_batches_per_target: z.number().int().min(1).max(1000),
    contacts: z.object({ never_contacted_days: Days, after_last_touch_days: Days }).strict(),
    source_fetches: z.object({ use_source_retain_days: z.literal(true) }),
    keep_days: z
      .object({
        provider_leads: Days,
        outbox: Days,
        mail_messages: Days,
        approvals: Days,
        webhook_events: Days,
        letters: Days,
        run_log: Days,
        dead_letters: Days,
      })
      .strict(),
    never_touch: z.array(z.string()),
  })
  .strict()
  .superRefine((c, ctx) => {
    for (const t of RETENTION_PROTECTED)
      if (!c.never_touch.includes(t))
        ctx.addIssue({
          code: "custom",
          path: ["never_touch"],
          message: `${t} must stay in never_touch (suppressions and Companies House facts are kept)`,
        });
    for (const t of Object.keys(c.keep_days))
      if ((RETENTION_PROTECTED as readonly string[]).includes(t))
        ctx.addIssue({ code: "custom", path: ["keep_days", t], message: `${t} is never wiped` });
  });
export type RetentionConfig = z.infer<typeof RetentionConfig>;

export function loadRetentionConfig(raw: unknown = retentionJson): RetentionConfig {
  const { _note, ...rest } = raw as Record<string, unknown>;
  return RetentionConfig.parse(rest);
}
