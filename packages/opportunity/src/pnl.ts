import { COST_KINDS, type CostKind, classifyCost, loadAllocatorConfig } from "@ae/config";
import type { CostEventRow, Storage } from "@ae/storage";
import { linkedMoney } from "./sales-link.ts";

/**
 * v4 Phase 5: one opportunity's profit and loss, computed in code from the two ledgers (rule 4):
 * - costs: its cost events (`cost_events.opportunity_id`), split by kind (acquisition / serve / build /
 *   overhead) and by the lifecycle stage they were spent in;
 * - revenue: its linked sales (`opportunity_sales`), never a default.
 *
 * Real money only: live mode, not dry-run (a simulated action costs nothing), not synthetic (rule 10),
 * and only events recorded before `asOf` (rule 11). With `includeSynthetic` (smoke tests and rehearsals,
 * which never feed learning) synthetic rows are added and the result says so.
 */
export interface OpportunityPnl {
  opportunity_id: string;
  as_of: string;
  synthetic_included: boolean;
  revenue_gbp: number;
  paid: number;
  costs: Record<CostKind, number>;
  total_cost_gbp: number;
  /** Costs per lifecycle stage (stage → kind → £). "before_start" is anything before the first stage. */
  by_stage: Record<string, Record<CostKind, number>>;
  margin_gbp: number;
  /** (revenue − all costs) ÷ all costs; 0 while nothing is spent. */
  margin_per_gbp: number;
  /** Acquisition cost per paying business; null until someone pays. */
  cac_gbp: number | null;
  /**
   * Serve cost per paying business per month (30 days, at least one month, from the first serve cost);
   * null until someone pays. The lifecycle's cost-to-serve diagnosis reads this.
   */
  cost_to_serve_gbp_per_month: number | null;
  events: number;
}

const round2 = (x: number) => Math.round(x * 100) / 100;
const zero = (): Record<CostKind, number> =>
  Object.fromEntries(COST_KINDS.map((k) => [k, 0])) as Record<CostKind, number>;

/** Whether a cost event is real money for P&L and learning (the same filter everywhere). */
export function isRealCost(
  e: Pick<CostEventRow, "mode" | "dry_run" | "synthetic" | "at">,
  o: { asOf: string; includeSynthetic?: boolean },
): boolean {
  return e.mode === "live" && !e.dry_run && (o.includeSynthetic || !e.synthetic) && e.at < o.asOf;
}

export async function opportunityPnl(
  storage: Storage,
  o: { opportunity_id: string; asOf: string; includeSynthetic?: boolean },
): Promise<OpportunityPnl> {
  const cfg = loadAllocatorConfig();
  const row = await storage.portfolio.opportunities.get(o.opportunity_id);
  const visits = row
    ? (await storage.portfolio.stages.list(o.opportunity_id, row.version)).map((v) => ({
        stage: v.stage as string,
        from: v.entered_at as string,
        to: (v.exited_at as string | null) ?? null,
      }))
    : [];
  const stageAt = (at: string) =>
    [...visits].reverse().find((v) => v.from <= at && (v.to === null || at < v.to))?.stage ??
    (visits[0] && at < visits[0].from ? "before_start" : (visits.at(-1)?.stage ?? "before_start"));

  const costs = zero();
  const byStage: Record<string, Record<CostKind, number>> = {};
  let events = 0;
  let firstServe: string | null = null;
  for (const e of await storage.costEvents.forOpportunity(o.opportunity_id)) {
    if (!isRealCost(e, o)) continue;
    const kind = e.cost_kind ?? classifyCost(e, cfg);
    const stage = e.stage ?? stageAt(e.at);
    costs[kind] += e.amount_gbp;
    if (kind === "serve" && (firstServe === null || e.at < firstServe)) firstServe = e.at;
    byStage[stage] ??= zero();
    (byStage[stage] as Record<CostKind, number>)[kind] += e.amount_gbp;
    events++;
  }
  for (const k of COST_KINDS) costs[k] = round2(costs[k]);
  for (const s of Object.values(byStage)) for (const k of COST_KINDS) s[k] = round2(s[k]);

  // Revenue counts every real touch's sale (holdout and dry-run touches can't be sold to: nothing was
  // sent), plus sales with no touch (an x402 endpoint sale). Test-mode payments never count.
  const touches = (await storage.touches.forOpportunity(o.opportunity_id)).filter(
    (t) => o.includeSynthetic || !t.synthetic,
  );
  const money = await linkedMoney(storage, {
    opportunity_id: o.opportunity_id,
    countedTouchIds: new Set(touches.map((t) => t.touch_id)),
    ...(o.includeSynthetic ? { includeSynthetic: true } : {}),
  });
  const total = round2(COST_KINDS.reduce((a, k) => a + costs[k], 0));
  const margin = round2(money.revenue_gbp - total);
  const months = firstServe
    ? Math.max(1, (Date.parse(o.asOf) - Date.parse(firstServe)) / (30 * 86_400_000))
    : 1;
  return {
    opportunity_id: o.opportunity_id,
    as_of: o.asOf,
    synthetic_included: o.includeSynthetic === true,
    revenue_gbp: money.revenue_gbp,
    paid: money.paid,
    costs,
    total_cost_gbp: total,
    by_stage: byStage,
    margin_gbp: margin,
    margin_per_gbp: total > 0 ? Math.round((margin / total) * 10_000) / 10_000 : 0,
    cac_gbp: money.paid > 0 ? round2(costs.acquisition / money.paid) : null,
    cost_to_serve_gbp_per_month: money.paid > 0 ? round2(costs.serve / money.paid / months) : null,
    events,
  };
}

/**
 * Writes the opportunity's money columns from its real P&L (never synthetic), so every page and the
 * allocators read the same numbers. Returns the P&L it wrote.
 */
export async function syncOpportunityMoney(
  storage: Storage,
  o: { opportunity_id: string; version: number; now: Date },
): Promise<OpportunityPnl> {
  const p = await opportunityPnl(storage, {
    opportunity_id: o.opportunity_id,
    asOf: o.now.toISOString(),
  });
  await storage.portfolio.opportunities.setMoney(o.opportunity_id, o.version, {
    spend_gbp: p.total_cost_gbp,
    revenue_gbp: Math.max(0, p.revenue_gbp),
    observed_cac_gbp: p.cac_gbp,
    observed_cost_to_serve_gbp: p.cost_to_serve_gbp_per_month,
  });
  return p;
}
