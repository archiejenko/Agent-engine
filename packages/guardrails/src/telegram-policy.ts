import { loadTelegramConfig, type TelegramClass, type TelegramConfig } from "@ae/config";
import type { DecisionRow, Storage } from "@ae/storage";

/**
 * Core build Phase 3 (Archie's decision T1, 2026-12-13): what may be decided from Telegram.
 *
 * In plain English:
 * - Saying no is always allowed (every option that spends nothing and sends nothing).
 * - A spend-only approval is allowed up to £50.
 * - For anything that sends email: the FIRST launch of a campaign is dashboard-only. A later send
 *   batch for a campaign that has already sent is allowed up to £50 AND up to 100 contacts.
 * - Going live, spend tiers, autonomy and every budget raise (even a £5 top-up) are dashboard-only.
 * - Follow-up 3 (2026-12-13): approvals from Telegram add up to at most £100 (assumed) in any rolling
 *   24 hours. Past that, Telegram can still say no; every approval goes to the dashboard.
 * - Anything not classified in packages/config/src/telegram.json is dashboard-only (fail closed).
 *
 * This is enforced in code, not prompts: decide() calls `telegramMayDecide` for every Telegram answer
 * and refuses if it says no, and the webhook checks it again before it even tries. Agents can't change
 * this file or its config (rule 14, CODEOWNERS).
 */

export type TelegramVerdict =
  /** amount_gbp: what this approval counts towards the rolling total (0 for saying no). */
  | { ok: true; class: TelegramClass; amount_gbp: number }
  | { ok: false; class: TelegramClass; reason: string };

/** Allocation states that mean the campaign has already sent at least once. */
const SENT_STATES = new Set(["sent", "cooling", "exhausted"]);

/**
 * The class of one option. The config wins; an option missing from the config is "no" only when it is
 * the decision's safe default (which, by rule 19, spends nothing and sends nothing), else "dashboard".
 */
export function telegramClassOf(
  type: string,
  option: string,
  safeDefault: string | null,
  cfg: TelegramConfig = loadTelegramConfig(),
): TelegramClass {
  const byType = cfg.policy[type];
  const c = byType?.[option];
  if (c) return c;
  return option === safeDefault ? "no" : "dashboard";
}

const gbp = (n: number) => `£${n.toFixed(2)}`;

/** The opportunity a campaign in a plan allocates to (the same rule as infra's outbound-plan). */
const opportunityOfCampaign = (c: { campaign_id: string; target?: { opportunity_id?: string } }) =>
  c.target?.opportunity_id ?? `opp_${c.campaign_id}`;

async function hasSent(storage: Storage, opportunityId: string): Promise<boolean> {
  const rows = await storage.campaignAllocations.forOpportunity(opportunityId);
  return rows.some((a) => SENT_STATES.has(a.state) && !a.synthetic);
}

/** What a send option would send: which campaigns, how many contacts, and whether each is live. */
async function sendScope(
  storage: Storage,
  x: DecisionRow,
): Promise<{ contacts: number; firstLaunch: string[] } | { unknown: string }> {
  const ctx = (x.context ?? {}) as Record<string, unknown>;
  if (x.type === "outbound_plan") {
    const planId = typeof ctx.plan_id === "string" ? ctx.plan_id : null;
    const plan = planId ? await storage.plans.get(planId) : null;
    if (!plan) return { unknown: "the plan can't be found" };
    const campaigns = plan.campaigns as {
      campaign_id: string;
      allocation: number;
      target?: { opportunity_id?: string };
    }[];
    if (campaigns.length === 0) return { unknown: "the plan has no campaigns" };
    const firstLaunch: string[] = [];
    for (const c of campaigns)
      if (!(await hasSent(storage, opportunityOfCampaign(c)))) firstLaunch.push(c.campaign_id);
    return { contacts: campaigns.reduce((s, c) => s + c.allocation, 0), firstLaunch };
  }
  if (x.type === "tool_send") {
    // Departments step 2: one deferred send. Like a draft card: one contact, in the campaign named.
    const opp = typeof ctx.opportunity_id === "string" ? ctx.opportunity_id : null;
    if (!opp) return { unknown: "this send isn't part of a campaign" };
    return { contacts: 1, firstLaunch: (await hasSent(storage, opp)) ? [] : [opp] };
  }
  if (x.type === "opportunity_draft") {
    const opp = (ctx.opportunity as { opportunity_id?: string } | null | undefined)?.opportunity_id;
    if (!opp) return { unknown: "this draft isn't part of a campaign" };
    return { contacts: 1, firstLaunch: (await hasSent(storage, opp)) ? [] : [opp] };
  }
  // Older one-off drafts (sme_outreach) and anything else that sends: not part of a live campaign.
  return { unknown: "this isn't part of a campaign that is already sending" };
}

/**
 * May this option of this open decision be chosen from Telegram, right now? Reads the decision's
 * current figures (money at stake, the ticket's cap, the plan's size), so a decision that grew since its
 * card was sent is checked at today's amount.
 */
export async function telegramMayDecide(
  storage: Storage,
  x: DecisionRow,
  option: string,
  cfg: TelegramConfig = loadTelegramConfig(),
  now: Date = new Date(),
): Promise<TelegramVerdict> {
  const cls = telegramClassOf(x.type, option, x.safe_default, cfg);
  const no = (reason: string): TelegramVerdict => ({ ok: false, class: cls, reason });
  if (!x.options.some((o) => o.key === option))
    return no("that isn't one of this decision's options");
  if (cls === "no") return { ok: true, class: cls, amount_gbp: 0 };
  if (cls === "dashboard")
    return no("this can only be decided on the dashboard (going live, budgets, tiers or autonomy)");
  const max = cfg.limits.max_gbp;
  let amount = Math.max(0, x.money_at_stake_gbp);
  if (x.type === "ticket") {
    // Approving a ticket lets it spend up to its cap: the larger of the two is what's at stake.
    const id =
      x.ticket_id ??
      ((x.context as { ticket_id?: unknown } | null)?.ticket_id as string | undefined) ??
      (x.source_ref.startsWith("ticket:") ? x.source_ref.slice("ticket:".length) : null);
    const t = id ? await storage.tickets.get(id) : null;
    if (!t) return no("the ticket can't be found");
    amount = Math.max(amount, t.budget_cap_gbp);
  }
  if (x.type === "graph_plan") {
    // Review fix 7 (2026-12-14): approving a plan lets it spend up to its own budget, so that (not the
    // estimated value on the card) is what counts against the £50 limit and the rolling total. The
    // plan is read fresh; one that can't be read is dashboard-only (fail closed).
    const ctx = (x.context ?? {}) as { graph_id?: unknown; version?: unknown };
    const m = /^graph:(.+)@(\d+)$/.exec(x.source_ref);
    const graphId = typeof ctx.graph_id === "string" ? ctx.graph_id : m?.[1];
    const version = typeof ctx.version === "number" ? ctx.version : m ? Number(m[2]) : NaN;
    const row =
      graphId && Number.isFinite(version) ? await storage.graphSpecs.get(graphId, version) : null;
    if (!row) return no("the plan can't be found");
    const specBudget = (row.spec as { budgetGbp?: unknown } | null)?.budgetGbp;
    const budgets = [row.worst_case_cost_gbp, typeof specBudget === "number" ? specBudget : null];
    if (budgets.every((b) => b === null || !Number.isFinite(b)))
      return no("the plan has no budget to measure: decide it on the dashboard");
    for (const b of budgets) if (b !== null && Number.isFinite(b)) amount = Math.max(amount, b);
  }
  if (amount > max) return no(`${gbp(amount)} is above the ${gbp(max)} Telegram limit`);
  // Follow-up 3: the rolling total. decide() re-checks this atomically when it records the approval.
  const roll = cfg.rolling_24h;
  const used = await storage.telegram.approvals.totalSince(rollingSince(now, cfg));
  if (used + amount > roll.max_gbp)
    return no(
      `Telegram has approved ${gbp(used)} in the last ${roll.window_hours} hours; ${gbp(amount)} more would pass the ${gbp(roll.max_gbp)} total${roll.assumed ? " (assumed)" : ""}: approve it on the dashboard`,
    );
  if (cls === "spend") return { ok: true, class: cls, amount_gbp: amount };
  // cls === "send"
  const scope = await sendScope(storage, x);
  if ("unknown" in scope) return no(`${scope.unknown}: decide it on the dashboard`);
  if (scope.firstLaunch.length > 0)
    return no(
      `the first launch of a campaign is dashboard-only (${scope.firstLaunch.slice(0, 3).join(", ")})`,
    );
  if (scope.contacts > cfg.limits.max_contacts)
    return no(
      `${scope.contacts} contacts is above the ${cfg.limits.max_contacts}-contact Telegram limit`,
    );
  return { ok: true, class: cls, amount_gbp: amount };
}

/** The start of the rolling window that ends at `now`. */
export const rollingSince = (now: Date, cfg: TelegramConfig = loadTelegramConfig()) =>
  new Date(now.getTime() - cfg.rolling_24h.window_hours * 3_600_000).toISOString();
