/**
 * The metric names an opportunity's exit, kill and success rules may read (PLAN.md §4). Every one is
 * computed in code from the ledger, the touches and the spend records (CLAUDE.md rule 4: all maths in
 * code). The opportunity compiler refuses a rule that names anything else, so a typo can never make a
 * rule silently false.
 */
export const KNOWN_METRICS = [
  // counts over the opportunity (real rows only: synthetic, holdout and dry-run excluded, rule 10)
  "sends",
  "replies",
  "positive_replies",
  "opt_outs",
  "complaints",
  "bounces",
  "paid",
  // rates (n = sends)
  "reply_rate",
  "positive_rate",
  "opt_out_rate",
  "complaint_rate",
  // money (GBP)
  "spent_gbp",
  "revenue_gbp",
  "margin_per_gbp",
  "cac_gbp",
  "first_year_value_gbp",
  "cost_to_serve_gbp_per_month",
  // time
  "days_since_start",
  "days_in_stage",
  // the current stage
  "stage.spent_gbp",
  "stage.cap_gbp",
  "stage.passed",
  "stage.days",
  // guardrails (read-only to the opportunity)
  "breaker.tripped_count_7d",
] as const;
export type MetricName = (typeof KNOWN_METRICS)[number];
export type Metrics = Record<MetricName, number | boolean>;
export const isKnownMetric = (n: string): n is MetricName =>
  (KNOWN_METRICS as readonly string[]).includes(n);
