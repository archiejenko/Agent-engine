/**
 * Spend caps per opportunity and per stage (PLAN.md §6, guardrail 6), as scopes of the existing budget
 * book (BudgetObject on Workers, LocalBudgetPort locally): a reservation goes through only if every scope
 * has room, all or nothing. The global daily cap stays the existing scope; these are added beside it.
 */
export interface CapScope {
  key: string;
  cap: number;
  seed_spent?: number;
}

export function opportunityCapScopes(o: {
  opportunity_id: string;
  version: number;
  budget_total_gbp: number;
  daily_max_gbp: number;
  stage: string;
  stage_cap_gbp: number;
  day: string;
  spent?: { total?: number; day?: number; stage?: number };
}): CapScope[] {
  const id = `${o.opportunity_id}@${o.version}`;
  if (o.stage_cap_gbp > o.budget_total_gbp)
    throw new Error(`stage ${o.stage} cap £${o.stage_cap_gbp} exceeds the opportunity budget`);
  return [
    { key: `opportunity:${id}`, cap: o.budget_total_gbp, seed_spent: o.spent?.total ?? 0 },
    { key: `opportunity:${id}:day:${o.day}`, cap: o.daily_max_gbp, seed_spent: o.spent?.day ?? 0 },
    {
      key: `opportunity:${id}:stage:${o.stage}`,
      cap: o.stage_cap_gbp,
      seed_spent: o.spent?.stage ?? 0,
    },
  ];
}
