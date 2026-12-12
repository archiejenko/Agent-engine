import { type DecisionsConfig, type InfraConfig, loadAllocatorConfig } from "@ae/config";
import {
  allocatePortfolio,
  type PortfolioInput,
  type PortfolioSplit,
  portfolioInput,
  rankOpportunity,
} from "@ae/opportunity";
import type { AllocationRunRow, DecisionRow, Storage } from "@ae/storage";
import { poolBalance } from "./graph-runtime.ts";

/**
 * v4 Phase 5: the weekly portfolio allocator (PLAN.md §5.2), run on Mondays by the decisions job.
 * - The week's total is the smallest of: the weekly total in `allocator.json` (an ASSUMED placeholder for
 *   Archie to set), seven days of the global daily cap, and what the agent pool holds (its runway).
 * - The split comes from `allocatePortfolio` over every running real opportunity, seeded by the week.
 * - ADVISORY until enough real opportunities each have a real paid outcome: the split arrives as one
 *   "Weekly budget split" card. Its safe default keeps last week's split, which spends nothing new
 *   (rule 19); a defaulted card is recorded as defaulted, never as Archie's approval.
 * - After that it's applied directly, inside the same total, and recorded as applied.
 * The current split is kept in the `allocation:current` control for the cockpit and the digest.
 */
export const ALLOCATION_CARD_TYPE = "budget_split";
export const ALLOCATION_CURRENT = "allocation:current";

/** The Monday (UTC) that starts the week of `now`, as YYYY-MM-DD. */
export function weekOf(now: Date): string {
  const d = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()));
  d.setUTCDate(d.getUTCDate() - ((d.getUTCDay() + 6) % 7));
  return d.toISOString().slice(0, 10);
}

async function sha256Hex(text: string): Promise<string> {
  const buf = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return [...new Uint8Array(buf)].map((x) => x.toString(16).padStart(2, "0")).join("");
}

export interface WeeklyAllocation {
  run: AllocationRunRow;
  inputs: PortfolioInput[];
  split: PortfolioSplit;
  card: DecisionRow | null;
}

export async function weeklyAllocation(
  storage: Storage,
  o: { cfg: InfraConfig; dcfg: DecisionsConfig; now: Date },
): Promise<WeeklyAllocation | null> {
  const acfg = loadAllocatorConfig();
  const week = weekOf(o.now);
  if (await storage.allocations.forWeek(week)) return null; // once a week
  const asOf = o.now.toISOString();
  // Real opportunities only (rule 10): a synthetic one never gets, or shapes, a real budget.
  const all = (await storage.portfolio.opportunities.latest()).filter((r) => !r.synthetic);
  const running = all.filter((r) => r.status === "running");
  if (running.length === 0) return null;
  const inputs: PortfolioInput[] = [];
  for (const r of running) inputs.push(await portfolioInput(storage, r, { asOf, all, cfg: acfg }));
  const pool = Math.max(0, await poolBalance(storage));
  const total =
    Math.round(
      Math.min(acfg.portfolio.weekly_total_gbp, o.cfg.caps.global_per_day_gbp * 7, pool) * 100,
    ) / 100;
  const seed = `allocation:${week}`;
  const split = allocatePortfolio(inputs, { total_gbp: total, seed, cfg: acfg });
  // Archie (2026-12-04): advice only until at least two real opportunities have real revenue.
  const revenueOpps = inputs.filter((i) => i.revenue_gbp > 0.005).length;
  const mode: AllocationRunRow["mode"] =
    revenueOpps >= acfg.portfolio.applied_after_revenue_opportunities ? "applied" : "advisory";
  const ranks = inputs.map((i) => ({ ...rankOpportunity(i, acfg), assumed: i.assumed }));
  const runId = crypto.randomUUID();
  const run: AllocationRunRow = {
    run_id: runId,
    week,
    mode,
    total_gbp: total,
    split: { ...split, ranks, pool_gbp: pool, revenue_opportunities: revenueOpps },
    inputs_hash: await sha256Hex(JSON.stringify(inputs)),
    seed,
    decision_id: null,
    synthetic: false,
    created_at: asOf,
  };
  if (!(await storage.allocations.add(run))) return null;
  if (mode === "applied") {
    await storage.controls.set(ALLOCATION_CURRENT, { week, run_id: runId, split }, "allocator");
    return { run, inputs, split, card: null };
  }
  const last = await storage.allocations.before(week);
  const lines = split.rows
    .map((r) => `${r.opportunity_id} £${r.allocated_gbp.toFixed(2)} (${r.bucket})`)
    .join(", ");
  const assumed = [...new Set(inputs.flatMap((i) => i.assumed))];
  const hours = o.dcfg.deadline_hours[ALLOCATION_CARD_TYPE] ?? 72;
  const card = await storage.decisions.open({
    type: ALLOCATION_CARD_TYPE,
    source_ref: `allocation:${runId}`,
    summary: `Weekly budget split, week of ${week} (advisory: ${revenueOpps} of ${acfg.portfolio.applied_after_revenue_opportunities} opportunities have real revenue${inputs.length < 2 ? "; moot with one opportunity" : ""}): £${total.toFixed(2)} → ${lines}; £${split.unallocated_gbp.toFixed(2)} unallocated.`,
    money_at_stake_gbp: total,
    money_kind: assumed.length ? "assumed" : "estimated",
    options: [
      {
        key: "apply",
        label: "Use this split",
        effect: "This week's budget per opportunity follows the split. Every cap still applies.",
      },
      {
        key: "keep_last_week",
        label: "Keep last week's split",
        effect: last
          ? `Nothing changes: last week's split (week of ${last.week}) stays.`
          : "Nothing changes: there's no earlier split, so no new budget is set.",
      },
    ],
    recommended: "apply",
    safe_default: "keep_last_week",
    deadline: new Date(o.now.getTime() + hours * 3_600_000).toISOString(),
    context: {
      kind: "budget_split",
      week,
      run_id: runId,
      total_gbp: total,
      split,
      ranks,
      assumed,
      last_week: last ? { week: last.week, split: last.split } : null,
    },
    synthetic: false,
  });
  await storage.allocations.setDecision(runId, card.id);
  return { run, inputs, split, card };
}

/** Archie's answer on the weekly card. Only his recorded "apply" changes the current split (rule 19). */
export async function applyAllocationAnswer(
  storage: Storage,
  x: DecisionRow,
  option: string,
  o: { defaulted: boolean; approvalId: string | null },
): Promise<void> {
  if (option !== "apply" || o.defaulted || !o.approvalId) return;
  const ctx = x.context as { week: string; run_id: string; split: PortfolioSplit };
  await storage.controls.set(
    ALLOCATION_CURRENT,
    { week: ctx.week, run_id: ctx.run_id, split: ctx.split, approval_id: o.approvalId },
    "archie",
  );
}
