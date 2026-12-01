import { z } from "zod";

/**
 * Missions (brain/build-reports/os-missions-plan.md). A mission is one approved bet worked by several
 * agents. It is a read model over v4 opportunities and today's experiments, not a table (D1). These
 * are the shapes it is built from and the shape it is served as.
 */

/** The six steps a mission is worked in; contact splits into email and letter. */
export const MissionStep = z.enum([
  "find",
  "read",
  "demo",
  "contact_email",
  "contact_letter",
  "reply",
  "close",
]);
export type MissionStep = z.infer<typeof MissionStep>;

/** The six steps as shown on the step track (contact is one node there). */
export const TRACK_STEPS = ["find", "read", "demo", "contact", "reply", "close"] as const;
export type TrackStep = (typeof TRACK_STEPS)[number];
export const trackStepOf = (s: MissionStep): TrackStep =>
  s === "contact_email" || s === "contact_letter" ? "contact" : s;

/**
 * A value shaped like a key (Stripe, GitHub, Slack, AWS, PEM, JWT). Shared by the panel guard and the
 * live-feed writer: nothing key-shaped reaches a screen (rule 20).
 */
export const SECRET_VALUE =
  /\b(?:sk|rk|pk|whsec)_(?:live|test)_[A-Za-z0-9]{6,}|\bgh[pousr]_[A-Za-z0-9]{20,}|\bxox[abprs]-[A-Za-z0-9-]{10,}|-----BEGIN [A-Z ]*PRIVATE KEY|\bAKIA[0-9A-Z]{16}\b|\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\./;

/** Hard ceiling for one reason's text; config `reason_max_chars` sets the (lower) working cap. */
export const REASON_HARD_MAX = 200;

/**
 * One reason a node gives for what it did, written by the node itself at step end. `code` comes from a
 * fixed list per node kind (mission-steps.json); `text` is short. Never raw model reasoning.
 */
export const AgentReason = z.strictObject({
  code: z.string().regex(/^[a-z][a-z0-9_]*$/),
  text: z.string().trim().min(1).max(REASON_HARD_MAX),
});
export type AgentReason = z.infer<typeof AgentReason>;

const SLUG_ID = z.string().min(1).max(200);

/**
 * One row of the live feed (telemetry `agent_actions`). A start row carries no reasons; an end row
 * carries 2–3; a fail row 1–3.
 */
export const AgentAction = z
  .strictObject({
    action_id: SLUG_ID,
    at: z.iso.datetime(),
    run_id: SLUG_ID.nullable(),
    graph_id: SLUG_ID.nullable(),
    node_id: SLUG_ID.nullable(),
    task_id: SLUG_ID.nullable(),
    mission_id: SLUG_ID.nullable(),
    mission_kind: z.enum(["opportunity", "experiment"]).nullable(),
    entity_id: SLUG_ID.nullable(),
    step: MissionStep,
    agent: z.string().min(1).max(40),
    phase: z.enum(["start", "end", "fail"]),
    action: z.string().trim().min(1).max(160),
    reasons: z.array(AgentReason).max(3),
    quote_ref: SLUG_ID.nullable(),
    cost_gbp: z.number().nonnegative(),
    synthetic: z.boolean(),
    dry_run: z.boolean(),
  })
  .refine((a) => (a.mission_id === null) === (a.mission_kind === null), {
    message: "mission_id and mission_kind go together",
  })
  .refine(
    (a) =>
      a.phase === "start"
        ? a.reasons.length === 0
        : a.phase === "end"
          ? a.reasons.length >= 2 && a.reasons.length <= 3
          : a.reasons.length >= 1 && a.reasons.length <= 3,
    { message: "reasons: none at start, 2–3 at end, 1–3 on failure" },
  );
export type AgentAction = z.infer<typeof AgentAction>;
/** A stored row: the action plus its feed position. */
export type AgentActionRow = AgentAction & { seq: number };

/** What a mission is measured against. Rates are 0–1. */
export const MissionTargets = z.strictObject({
  reply_rate: z.number().min(0).max(1),
  reply_to_customer: z.number().min(0).max(1),
  max_cost_per_reply_gbp: z.number().positive(),
});
export type MissionTargets = z.infer<typeof MissionTargets>;

/**
 * An industry code, always with its classification system and pinned version (Archie, 2026-12-01):
 * UK SIC 2007 (5 digits, Companies House) or US NAICS 2022 (6 digits, Census). Stored as
 * `<system>:<version>:<code>`, e.g. `naics:2022:621210`.
 */
export const IndustryCode = z.discriminatedUnion("system", [
  z.strictObject({
    system: z.literal("sic"),
    version: z.literal("2007"),
    code: z.string().regex(/^\d{5}$/),
  }),
  z.strictObject({
    system: z.literal("naics"),
    version: z.literal("2022"),
    code: z.string().regex(/^\d{6}$/),
  }),
]);
export type IndustryCode = z.infer<typeof IndustryCode>;
export const industryCodeKey = (c: IndustryCode) => `${c.system}:${c.version}:${c.code}`;
export const sic2007 = (code: string): IndustryCode => ({ system: "sic", version: "2007", code });
export const naics2022 = (code: string): IndustryCode => ({
  system: "naics",
  version: "2022",
  code,
});

/** A place code: a UK ONS district (LAD, e.g. E08000003) or a US county (5-digit FIPS, e.g. 12086). */
export const PlaceCode = z.union([z.string().regex(/^[ENSW]\d{8}$/), z.string().regex(/^\d{5}$/)]);

/**
 * The `mission` block of a signed opportunity config (and, optionally, of an idea card): the challenge
 * in plain words, the bet, its targets, and where it works (industry codes with their versions, and
 * place codes). Read from `config.mission`; a missing or invalid block means "Untitled bet" with
 * assumed targets.
 */
export const MissionBlock = z.strictObject({
  title: z.string().trim().min(3).max(90),
  bet: z.string().trim().min(3).max(400),
  targets: MissionTargets,
  industry_codes: z.array(IndustryCode).max(50).optional(),
  place_codes: z.array(PlaceCode).max(100).optional(),
});
export type MissionBlock = z.infer<typeof MissionBlock>;

export const MissionStatusTag = z.enum(["earning", "needs_you", "live", "running", "paused"]);
export type MissionStatusTag = z.infer<typeof MissionStatusTag>;

export interface MissionStepView {
  step: MissionStep;
  count: number;
  cost_gbp: number;
  agent: string;
}

/** A mission as served to the dashboard. Money is GBP; every figure says what kind it is. */
export interface Mission {
  id: string;
  kind: "opportunity" | "experiment";
  /** UK or US: each mission works in one market, and its money is in that market's currency. */
  market: "UK" | "US";
  title: string;
  challenge: string | null;
  bet: string | null;
  targets: MissionTargets;
  /** True until the targets are set in a signed config (D3, rule 23). */
  targets_assumed: boolean;
  /** Mission sector key, "mixed", "other", or "unclassified" (no industry codes yet). */
  sector: string;
  /** Place name, or null when not set. */
  place: string | null;
  status: string;
  tag: MissionStatusTag;
  budget_gbp: number;
  spent_gbp: number;
  /** Spend that only happened in dry run (shown, never counted as real). */
  simulated_spend_gbp: number;
  /** Days since the mission started (1 on its first day), or null before it starts. */
  day: number | null;
  steps: MissionStepView[];
  current_step: MissionStep | null;
  live: {
    agent: string;
    action: string;
    step: MissionStep;
    at: string;
    reasons: AgentReason[];
    entity_id: string | null;
  } | null;
  /** Real (not test-mode) revenue so far; "none" until there is some (no estimate is shown as a result). */
  result: { revenue_gbp: number; kind: "real" | "none" };
  open_decisions: string[];
  synthetic: boolean;
}
