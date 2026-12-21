import { z } from "zod";
import goliveJson from "./golive.json" with { type: "json" };
import goliveConfirmedJson from "./golive-confirmed.json" with { type: "json" };

/**
 * The go-live checklist on the Hub (Archie, 2026-12-21): one step per tick box in docs/live-cutover.md,
 * and the steps Archie has confirmed by hand. Both files are read-only to the app; Archie changes them
 * by pull request. The checks named here are read-only functions in apps/api/src/golive.ts.
 */

/** Checks with a reader. `key:<NAME>` is "that key is saved" (keys.json names only, never a value). */
export const GOLIVE_CHECKS = [
  "access_vars",
  "migrations_core_24",
  "migrations_core_19",
  "heartbeats_10min",
  "secrets_store_vars",
  "any_key_saved",
  "model_live",
  "lia_ref",
  "notice_url",
  "claim_terms",
  "inboxes_exist",
  "inboxes_linked",
  "real_evals",
  "opportunity_signed",
  "footer_wording",
  "sales_linked",
  "graph_flags",
  "smartlead_keys",
  "booking_url",
  "sender_details",
  "trading_disclosures",
  "demo_host",
  "campaign_launched",
  "kill_switch_off",
  "letters_allowed",
  "stripe_keys",
  "offer_price",
] as const;
export type GoLiveCheck = (typeof GOLIVE_CHECKS)[number] | `key:${string}`;

const Check = z.union([z.enum(GOLIVE_CHECKS), z.string().regex(/^key:[A-Z0-9_]+$/)]);

export const GoLiveStep = z
  .object({
    id: z.string().regex(/^s[0-9][a-z]?\.[a-z0-9_]+$/),
    stage: z.string().min(1),
    title: z.string().min(3).max(80),
    /** The start of the step's tick-box line (or numbered item) in the cutover doc. */
    doc: z.string().min(5),
    /** What it needs from Archie, in one line. */
    ask: z.string().min(5).max(140),
    check: Check.nullable(),
    blocks: z.enum(["first_send", "first_sale"]).nullable(),
    /** Only where the cutover doc states a duration; `doc` quotes it. Never invented. */
    lead_time: z
      .object({
        text: z.string().min(1),
        min_weeks: z.number().positive(),
        max_weeks: z.number().positive(),
        doc: z.string().min(5),
      })
      .strict()
      .refine((l) => l.max_weeks >= l.min_weeks, "max_weeks below min_weeks")
      .optional(),
  })
  .strict();
export type GoLiveStep = z.infer<typeof GoLiveStep>;

export const GoLiveConfig = z
  .object({
    version: z.number().int().positive(),
    doc_path: z.string(),
    stages: z
      .array(
        z
          .object({
            id: z.string().min(1),
            title: z.string().min(2),
            folded: z
              .object({ steps_in_doc: z.number().int().positive(), line: z.string().min(5) })
              .strict()
              .optional(),
          })
          .strict(),
      )
      .min(1),
    role_only_line: z.string().min(10),
    steps: z.array(GoLiveStep).min(1),
  })
  .strict()
  .superRefine((c, ctx) => {
    const stages = new Map(c.stages.map((s) => [s.id, s]));
    if (stages.size !== c.stages.length)
      ctx.addIssue({ code: "custom", message: "duplicate stage id" });
    const ids = new Set<string>();
    let lastStage = -1;
    const order = c.stages.map((s) => s.id);
    for (const s of c.steps) {
      if (ids.has(s.id)) ctx.addIssue({ code: "custom", message: `duplicate step id ${s.id}` });
      ids.add(s.id);
      const st = stages.get(s.stage);
      if (!st) ctx.addIssue({ code: "custom", message: `${s.id}: unknown stage ${s.stage}` });
      else if (st.folded)
        ctx.addIssue({ code: "custom", message: `${s.id}: stage ${s.stage} is folded` });
      const i = order.indexOf(s.stage);
      if (i < lastStage)
        ctx.addIssue({ code: "custom", message: `${s.id}: steps must follow the stage order` });
      lastStage = Math.max(lastStage, i);
    }
  });
export type GoLiveConfig = z.infer<typeof GoLiveConfig>;

export const GoLiveConfirmed = z
  .object({
    confirmed: z.array(
      z
        .object({
          step_id: z.string().min(1),
          confirmed_on: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
          note: z.string(),
        })
        .strict(),
    ),
  })
  .strict();
export type GoLiveConfirmed = z.infer<typeof GoLiveConfirmed>;

const withoutNote = (raw: unknown) => {
  const { _note, ...rest } = raw as Record<string, unknown>;
  return rest;
};

export function loadGoLiveConfig(raw: unknown = goliveJson): GoLiveConfig {
  return GoLiveConfig.parse(withoutNote(raw));
}

/**
 * Archie's hand confirmations, checked against the step list: every step_id must exist, appear once,
 * and be a step nothing records (a step with a check is decided by its record, never by a tick).
 */
export function loadGoLiveConfirmed(
  raw: unknown = goliveConfirmedJson,
  steps: GoLiveConfig = loadGoLiveConfig(),
): GoLiveConfirmed {
  const c = GoLiveConfirmed.parse(withoutNote(raw));
  const byId = new Map(steps.steps.map((s) => [s.id, s]));
  const seen = new Set<string>();
  for (const e of c.confirmed) {
    const s = byId.get(e.step_id);
    if (!s) throw new Error(`golive-confirmed.json: unknown step_id ${e.step_id}`);
    if (s.check)
      throw new Error(
        `golive-confirmed.json: ${e.step_id} is read from its record (${s.check}); it can't be confirmed by hand`,
      );
    if (seen.has(e.step_id)) throw new Error(`golive-confirmed.json: ${e.step_id} is listed twice`);
    seen.add(e.step_id);
    if (Number.isNaN(Date.parse(`${e.confirmed_on}T00:00:00Z`)))
      throw new Error(`golive-confirmed.json: ${e.step_id} has a bad date ${e.confirmed_on}`);
  }
  return c;
}
