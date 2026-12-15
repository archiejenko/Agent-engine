import { type AutonomyLevelsConfig, loadAutonomyLevelsConfig } from "@ae/config";
import type { ToolAction } from "@ae/contracts";

/**
 * Departments plan step 2: the ONE proceed / block / defer decision for a tool call. Pure, no model, no
 * storage (rule 4). The tool registry asks it on every call; the existing checks (allocation gate, kill
 * switches, dry run, caps) still apply after a `proceed`.
 *
 * - `block`: never allowed, whatever the level (wallet_spend).
 * - `defer`: needs Archie. The registry throws ToolDeferredError; nothing is recorded or attempted.
 * - `proceed`: the level allows it without asking.
 *
 * Fixed rows, at every level:
 * 1. wallet_spend is blocked (decision G: there is no wallet code);
 * 2. anything that publishes or sends outside an approved campaign defers;
 * 3. a spend above the department's approval threshold defers (a spend at or under it proceeds).
 * Otherwise the level's `proceeds` list (autonomy-levels.json) decides, and the rest defers.
 */
export type PolicyVerdict = "proceed" | "block" | "defer";

export interface ActionPolicyInput {
  /** The department's autonomy_level from its spec (0–3). Unknown department: 0. */
  department_level: number;
  /** The tool's declared action; undefined counts as publish_external (fail closed). */
  action: ToolAction | undefined;
  /** The most this call could cost, in GBP (the listed price, or the maximum for a variable one). */
  amount_gbp: number;
  /** The department's approval_threshold_gbp. */
  approval_threshold_gbp: number;
  /** True only when the call acts on a business holding an allocation Archie approved (allocation gate). */
  in_approved_campaign: boolean;
}

export interface PolicyResult {
  verdict: PolicyVerdict;
  /** Which row decided, for the run log and the decision card. */
  rule: string;
  /** The action judged (the declared one, or publish_external for an untyped tool). */
  action: ToolAction;
}

const SENDS: ReadonlySet<ToolAction> = new Set([
  "send_reply_in_campaign",
  "send_campaign_email",
  "publish_external",
]);

/** Levels outside 0–3 (or not whole numbers) count as 0, the most restrictive. */
export const levelKey = (n: number): "0" | "1" | "2" | "3" =>
  Number.isInteger(n) && n >= 0 && n <= 3 ? (String(n) as "0" | "1" | "2" | "3") : "0";

export function actionPolicy(
  i: ActionPolicyInput,
  cfg: AutonomyLevelsConfig = loadAutonomyLevelsConfig(),
): PolicyResult {
  const action: ToolAction = i.action ?? "publish_external";
  if (action === "wallet_spend")
    return { verdict: "block", rule: "wallet_spend is always blocked", action };
  if (SENDS.has(action) && !i.in_approved_campaign)
    return { verdict: "defer", rule: "sending outside an approved campaign needs Archie", action };
  const amount = Number.isFinite(i.amount_gbp)
    ? Math.max(0, i.amount_gbp)
    : Number.POSITIVE_INFINITY;
  const threshold = Number.isFinite(i.approval_threshold_gbp)
    ? Math.max(0, i.approval_threshold_gbp)
    : 0;
  if (amount > threshold + 1e-9)
    return {
      verdict: "defer",
      rule: `costs up to £${amount.toFixed(2)}, over the £${threshold.toFixed(2)} approval threshold`,
      action,
    };
  if (action === "spend")
    return { verdict: "proceed", rule: "spend within the approval threshold", action };
  const level = levelKey(i.department_level);
  const allowed = (cfg.levels[level].proceeds as readonly string[]).includes(action);
  return allowed
    ? { verdict: "proceed", rule: `level ${level} allows ${action}`, action }
    : { verdict: "defer", rule: `level ${level} doesn't allow ${action} without Archie`, action };
}

const RUNG_ORDER = ["R0", "D1", "S2", "V3"] as const;
export type LadderRung = (typeof RUNG_ORDER)[number];

/** The node rung a department level caps the v4 ladder at (autonomy-levels.json). */
export function departmentCeilingRung(
  level: number,
  cfg: AutonomyLevelsConfig = loadAutonomyLevelsConfig(),
): LadderRung {
  return cfg.levels[levelKey(level)].rung;
}

/** The lower of two rungs: the effective rung is min(node rung or ceiling, department ceiling). */
export function lowerRung(a: LadderRung, b: LadderRung): LadderRung {
  return RUNG_ORDER.indexOf(a) <= RUNG_ORDER.indexOf(b) ? a : b;
}
