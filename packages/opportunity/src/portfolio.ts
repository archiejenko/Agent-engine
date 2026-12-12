import { type AllocatorConfig, loadAllocatorConfig } from "@ae/config";
import type { OpportunityConfig, OpportunityRow } from "@ae/contracts";
import type { Storage } from "@ae/storage";
import { betaDraw, rngFrom } from "./allocate.ts";
import { opportunityPnl } from "./pnl.ts";

/**
 * v4 Phase 5 (PLAN.md §5.1–5.2): ranking with the reuse bonus, and the weekly portfolio allocator. All
 * maths in code (rule 4), from the ledgers only (rule 12): real sends, real linked sales and the cost
 * ledger, synthetic and holdout excluded, recorded before asOf (rule 11). Numbers that aren't measured
 * yet are labelled assumed (rule 23) on every result.
 */

export type Bucket = "exploit" | "adjacent" | "explore";
export const BUCKETS: Bucket[] = ["exploit", "adjacent", "explore"];

export interface PortfolioInput {
  opportunity_id: string;
  version: number;
  status: string;
  stage: string;
  problem_id: string;
  segment_id: string;
  parent_opportunity_id: string | null;
  /** Real sends (not holdout, synthetic or dry-run). */
  sends: number;
  /** Real paying businesses. */
  paid: number;
  /** Real revenue (linked sales, net of refunds; never test-mode, synthetic or holdout). */
  revenue_gbp: number;
  margin_gbp: number;
  /** Real acquisition cost so far. */
  acquisition_gbp: number;
  /** Serve cost per paying business per month, measured; null if no one has paid yet. */
  serve_gbp_per_month: number | null;
  /** setup + 12 × the mean monthly price; 0 while prices are unset. */
  first_year_value_gbp: number;
  /** Planned acquisition cost per send (stage cap ÷ planned sends), used until sends exist. */
  planned_acq_per_send_gbp: number;
  /** What's left of the current stage's cap. */
  stage_remaining_gbp: number;
  budget_total_gbp: number;
  /** Build/connect cost this opportunity avoids by reusing other opportunities' assets. */
  reuse_savings_gbp: number;
  /** The P(paid) prior: the route × channel's measured rate, else the assumed prior. */
  prior: { alpha: number; beta: number; assumed: boolean };
  /** Which numbers are assumed, for the card. */
  assumed: string[];
}

export interface Ranked {
  opportunity_id: string;
  p_paid: number;
  acq_per_send_gbp: number;
  expected_margin_per_gbp: number;
  reuse_bonus: number;
  score: number;
}

const round4 = (x: number) => Math.round(x * 10_000) / 10_000;

/** Expected margin per £ at a given P(paid) per send. */
function marginPerGbp(i: PortfolioInput, p: number): { value: number; acq: number } {
  const acq =
    i.sends > 0 && i.acquisition_gbp > 0 ? i.acquisition_gbp / i.sends : i.planned_acq_per_send_gbp;
  if (acq <= 0) return { value: 0, acq: 0 };
  const serveYear = (i.serve_gbp_per_month ?? 0) * 12;
  return { value: (p * (i.first_year_value_gbp - serveYear) - acq) / acq, acq };
}

const posterior = (i: PortfolioInput) => ({
  a: i.prior.alpha + i.paid,
  b: i.prior.beta + Math.max(0, i.sends - i.paid),
});

/**
 * score = expected margin per £ + reuse bonus (PLAN.md §5.1).
 * expected margin per £ = (P(paid) × (first-year value − a year's serve cost) − acquisition cost per
 * send) ÷ acquisition cost per send, with P(paid) the posterior mean. reuse bonus = savings ÷ planned
 * budget, capped.
 */
export function rankOpportunity(
  i: PortfolioInput,
  cfg: AllocatorConfig = loadAllocatorConfig(),
): Ranked {
  const { a, b } = posterior(i);
  const p = a / (a + b);
  const m = marginPerGbp(i, p);
  const reuse =
    i.budget_total_gbp > 0
      ? Math.min(cfg.ranking.reuse_bonus_cap, i.reuse_savings_gbp / i.budget_total_gbp)
      : 0;
  return {
    opportunity_id: i.opportunity_id,
    p_paid: round4(p),
    acq_per_send_gbp: round4(m.acq),
    expected_margin_per_gbp: round4(m.value),
    reuse_bonus: round4(reuse),
    score: round4(m.value + reuse),
  };
}

/** exploit: ≥1 paid and margin > 0; adjacent: spawned from, or sharing a problem or segment with, an exploit one. */
export function bucketsOf(inputs: PortfolioInput[]): Record<string, Bucket> {
  const exploit = inputs.filter((i) => i.paid >= 1 && i.margin_gbp > 0);
  const ids = new Set(exploit.map((i) => i.opportunity_id));
  const out: Record<string, Bucket> = {};
  for (const i of inputs) {
    if (ids.has(i.opportunity_id)) out[i.opportunity_id] = "exploit";
    else if (
      (i.parent_opportunity_id && ids.has(i.parent_opportunity_id)) ||
      exploit.some((e) => e.problem_id === i.problem_id || e.segment_id === i.segment_id)
    )
      out[i.opportunity_id] = "adjacent";
    else out[i.opportunity_id] = "explore";
  }
  return out;
}

export interface AllocationRow {
  opportunity_id: string;
  bucket: Bucket;
  floor_gbp: number;
  allocated_gbp: number;
  /** Thompson draw (or the score, in "mean" mode) that set the order inside the bucket. */
  draw: number;
  score: number;
}

export interface PortfolioSplit {
  total_gbp: number;
  rows: AllocationRow[];
  bucket_gbp: Record<Bucket, number>;
  unallocated_gbp: number;
  mode: "thompson" | "mean";
  seed: string;
}

/**
 * The week's split (PLAN.md §5.2), in whole pence so it reproduces exactly:
 * 1. every running opportunity gets its floor (stage_floor_gbp, at most its remaining stage cap), scaled
 *    down evenly if the floors alone exceed the week;
 * 2. the rest is split into buckets (exploit 70 / adjacent 20 / explore 10); an empty bucket's share
 *    moves to the next non-empty one (exploit → adjacent → explore → exploit);
 * 3. inside a bucket, opportunities are funded in order of one Thompson draw each from their margin-per-£
 *    posterior (or of their score, in "mean" mode), each up to its remaining stage cap and the per-
 *    opportunity ceiling (max_share of the week, floor included). What a bucket can't place stays
 *    unallocated: nothing is pushed past a cap.
 */
export function allocatePortfolio(
  inputs: PortfolioInput[],
  o: { total_gbp: number; seed: string; mode?: "thompson" | "mean"; cfg?: AllocatorConfig },
): PortfolioSplit {
  const cfg = o.cfg ?? loadAllocatorConfig();
  const pc = cfg.portfolio;
  const mode = o.mode ?? "thompson";
  const running = inputs.filter((i) => i.status === "running");
  const total = Math.max(0, Math.round(o.total_gbp * 100));
  const ceiling = Math.floor(total * pc.max_share);
  const cap = (i: PortfolioInput) =>
    Math.max(0, Math.min(Math.round(i.stage_remaining_gbp * 100), ceiling));

  // 1. Floors.
  const wanted = running.map((i) => Math.min(Math.round(pc.stage_floor_gbp * 100), cap(i)));
  const wantedSum = wanted.reduce((a, x) => a + x, 0);
  const floors =
    wantedSum <= total
      ? wanted
      : wanted.map((w) => Math.floor((w * total) / Math.max(1, wantedSum)));
  const alloc = new Map(running.map((i, k) => [i.opportunity_id, floors[k] as number]));
  const rest = total - floors.reduce((a, x) => a + x, 0);

  // 2. Buckets.
  const bucket = bucketsOf(running);
  const members = (b: Bucket) => running.filter((i) => bucket[i.opportunity_id] === b);
  const money: Record<Bucket, number> = { exploit: 0, adjacent: 0, explore: 0 };
  const nonEmpty = BUCKETS.filter((b) => members(b).length > 0);
  if (nonEmpty.length > 0) {
    for (const b of BUCKETS) {
      // An empty bucket's share moves to the next non-empty one, in order.
      let target = b;
      while (members(target).length === 0)
        target = BUCKETS[(BUCKETS.indexOf(target) + 1) % BUCKETS.length] as Bucket;
      money[target] += Math.floor(rest * pc.bucket_shares[b]);
    }
    // The rounding remainder (a few pence at most) goes to the first non-empty bucket.
    money[nonEmpty[0] as Bucket] += rest - (money.exploit + money.adjacent + money.explore);
  }

  // 3. Inside each bucket, in draw order.
  const rows: AllocationRow[] = [];
  const rng = rngFrom(o.seed);
  const drawOf = new Map<string, number>();
  const scoreOf = new Map<string, number>();
  for (const i of running) {
    const r = rankOpportunity(i, cfg);
    scoreOf.set(i.opportunity_id, r.score);
    if (mode === "mean") drawOf.set(i.opportunity_id, r.score);
    else {
      const { a, b } = posterior(i);
      drawOf.set(
        i.opportunity_id,
        round4(marginPerGbp(i, betaDraw(a, b, rng)).value + r.reuse_bonus),
      );
    }
  }
  let unallocated = 0;
  for (const b of BUCKETS) {
    let left = money[b];
    const order = members(b).sort(
      (x, y) =>
        (drawOf.get(y.opportunity_id) as number) - (drawOf.get(x.opportunity_id) as number) ||
        x.opportunity_id.localeCompare(y.opportunity_id),
    );
    for (const i of order) {
      const have = alloc.get(i.opportunity_id) as number;
      const give = Math.max(0, Math.min(left, cap(i) - have));
      alloc.set(i.opportunity_id, have + give);
      left -= give;
    }
    unallocated += left;
  }
  for (const i of running)
    rows.push({
      opportunity_id: i.opportunity_id,
      bucket: bucket[i.opportunity_id] as Bucket,
      floor_gbp: (floors[running.indexOf(i)] as number) / 100,
      allocated_gbp: (alloc.get(i.opportunity_id) as number) / 100,
      draw: drawOf.get(i.opportunity_id) as number,
      score: scoreOf.get(i.opportunity_id) as number,
    });
  return {
    total_gbp: total / 100,
    rows,
    bucket_gbp: {
      exploit: money.exploit / 100,
      adjacent: money.adjacent / 100,
      explore: money.explore / 100,
    },
    unallocated_gbp: unallocated / 100,
    mode,
    seed: o.seed,
  };
}

// ---- inputs from the ledgers

/** First-year value: setup + 12 × the mean monthly price (0 while prices are unset, labelled assumed). */
export function firstYearValue(c: OpportunityConfig): { gbp: number; assumed: boolean } {
  const monthly = c.arms.price.map((p) => p.monthly_gbp).filter((x): x is number => x !== null);
  const setup = c.route.offer.setup_gbp;
  if (monthly.length === 0 || setup === null) return { gbp: 0, assumed: true };
  return {
    gbp: setup + (12 * monthly.reduce((a, x) => a + x, 0)) / monthly.length,
    assumed: false,
  };
}

/** Builds one opportunity's allocator inputs from the ledgers, as of `asOf` (rule 11). */
export async function portfolioInput(
  storage: Storage,
  row: OpportunityRow,
  o: { asOf: string; all: OpportunityRow[]; cfg?: AllocatorConfig },
): Promise<PortfolioInput> {
  const cfg = o.cfg ?? loadAllocatorConfig();
  const c = row.config as unknown as OpportunityConfig;
  const assumed: string[] = [];
  const pnl = await opportunityPnl(storage, { opportunity_id: row.opportunity_id, asOf: o.asOf });
  const realSends = async (id: string) =>
    (await storage.touches.forOpportunity(id)).filter(
      (t) =>
        (t.status === "sent" || t.status === "bounced") &&
        !t.holdout &&
        !t.synthetic &&
        !t.dry_run &&
        t.sent_at !== null &&
        t.sent_at < o.asOf,
    ).length;
  const sends = await realSends(row.opportunity_id);
  // The prior: other real opportunities on the same route × channel, if they have sends.
  let ps = 0;
  let pp = 0;
  for (const other of o.all)
    if (
      other.opportunity_id !== row.opportunity_id &&
      !other.synthetic &&
      other.route_id === row.route_id &&
      other.channel_id === row.channel_id
    ) {
      ps += await realSends(other.opportunity_id);
      pp += (await opportunityPnl(storage, { opportunity_id: other.opportunity_id, asOf: o.asOf }))
        .paid;
    }
  const base = cfg.ranking.prior;
  const prior =
    ps > 0
      ? { alpha: base.alpha + pp, beta: base.beta + Math.max(0, ps - pp), assumed: false }
      : { ...base };
  if (prior.assumed) assumed.push("P(paid) prior");
  const fyv = firstYearValue(c);
  if (fyv.assumed) assumed.push("first-year value (prices unset)");
  const stages = await storage.portfolio.stages.list(row.opportunity_id, row.version);
  const open = stages.find((s) => !s.exited_at && s.stage === row.stage);
  const stageCfg = (c.stages as Record<string, { cap_gbp: number; units?: { sends?: number } }>)[
    row.stage
  ];
  const stageCap = open?.cap_gbp ?? stageCfg?.cap_gbp ?? 0;
  const stageSpent = Object.values(pnl.by_stage[row.stage] ?? {}).reduce((a, x) => a + x, 0);
  const smoke = (c.stages as Record<string, { cap_gbp: number; units?: { sends?: number } }>)
    .smoke_test;
  const planned =
    smoke?.units?.sends && smoke.units.sends > 0 ? smoke.cap_gbp / smoke.units.sends : 0;
  if (!(sends > 0 && pnl.costs.acquisition > 0))
    assumed.push("acquisition cost per send (planned)");
  if (pnl.cost_to_serve_gbp_per_month === null) assumed.push("cost to serve (none measured)");
  // Reuse: each expected asset that already exists, made by another (real) opportunity.
  let savings = 0;
  for (const kind of c.assets_expected ?? []) {
    const ref = `${c.route.route_id}×${c.channel.channel_id}/${c.segment.market}/${kind}`;
    const a = await storage.assetByRef(kind, ref);
    if (a && !a.synthetic && a.created_by_opportunity_id !== row.opportunity_id) {
      const v = cfg.ranking.reuse_cost_gbp[kind];
      savings += typeof v === "number" ? v : 0;
    }
  }
  if (savings > 0 && cfg.ranking.reuse_cost_gbp.assumed) assumed.push("reuse costs");
  return {
    opportunity_id: row.opportunity_id,
    version: row.version,
    status: row.status,
    stage: row.stage,
    problem_id: row.problem_id,
    segment_id: row.segment_id,
    parent_opportunity_id: row.parent_opportunity_id,
    sends,
    paid: pnl.paid,
    revenue_gbp: pnl.revenue_gbp,
    margin_gbp: pnl.margin_gbp,
    acquisition_gbp: pnl.costs.acquisition,
    serve_gbp_per_month: pnl.cost_to_serve_gbp_per_month,
    first_year_value_gbp: fyv.gbp,
    planned_acq_per_send_gbp: Math.round(planned * 10_000) / 10_000,
    stage_remaining_gbp: Math.max(0, Math.round((stageCap - stageSpent) * 100) / 100),
    budget_total_gbp: c.budget.total_gbp,
    reuse_savings_gbp: savings,
    prior: { alpha: prior.alpha, beta: prior.beta, assumed: prior.assumed },
    assumed,
  };
}
