import { type LifecycleConfig, loadLifecycleConfig } from "@ae/config";
import type { OpportunityConfig } from "@ae/contracts";
import { canonicalJson, sha256Hex } from "@ae/graph";
import type { Storage } from "@ae/storage";
import type { StageName } from "./compile-config.ts";
import { ExprError, holds } from "./expr.ts";
import type { Metrics } from "./metrics.ts";
import { opportunityPnl, syncOpportunityMoney } from "./pnl.ts";
import { linkedMoney, NEEDS_SALES_LINK, type SalesLink, salesLinkage } from "./sales-link.ts";

/**
 * The opportunity lifecycle (v4 Phase 4, PLAN.md §5.4). Deterministic: no model, all maths in code.
 *
 * A stage ends when (checked in this order):
 * 1. a kill rule holds (a breaker count is one of them)                              → kill
 * 2. its exit `pass` rule holds                                                       → next stage
 *    (blocked, and the opportunity stays, while the next stage needs prices Archie hasn't set)
 *    (in `serve`, the config's `success.scale_when` moves it to scale)
 * 3. its exit `fail` rule holds, its cap is spent, or its `max_days` have passed     → failed
 *    A stage with no `pass` rule (build_minimum) passes when its days run out without failing.
 * Before ANY kill or failure, `diagnose_failure` runs the §5.4 table in order. `insufficient_data` extends
 * the stage once (≤ 50% more cap); every other class ends the opportunity, with a respawn proposal where
 * the table gives one (never started: a proposal needs Archie's contract).
 * Every exit, killed or not, writes its assets.
 *
 * Rules are parsed by the expression grammar (expr.ts), never `eval`ed. A rule naming a metric we don't
 * have fails closed: the opportunity stays where it is and the error is reported.
 */
export const NEXT: Record<StageName, StageName | "scale"> = {
  smoke_test: "build_minimum",
  build_minimum: "distribute",
  distribute: "serve",
  serve: "scale",
};

export type DiagnosisClass =
  | "insufficient_data"
  | "wrong_channel"
  | "weak_offer"
  | "cost_to_serve_too_high"
  | "no_demand";

/** What the diagnosis table reads besides the metrics. */
export interface DiagnosisInputs {
  /** The problem's evidence strength (0–1). */
  problem_evidence: number;
  /** No deliverability breaker open on the opportunity's inboxes. */
  deliverability_ok: boolean;
  /** Share of replies classed "not now" or about price. */
  not_now_or_price_share: number;
  /** The stage was already extended once for insufficient data. */
  already_extended: boolean;
}

export interface Diagnosis {
  class: DiagnosisClass;
  rule_id: string;
  action: "extend" | "spawn_next_channel" | "spawn_new_offer" | "kill_route" | "kill";
  respawn: { channel_id?: string; note: string } | null;
}

/** The §5.4 table, in order. Thresholds come from config (lifecycle.json). */
export function diagnoseFailure(
  c: OpportunityConfig,
  m: Metrics,
  d: DiagnosisInputs,
  t: LifecycleConfig = loadLifecycleConfig(),
): Diagnosis {
  const n = (k: keyof Metrics) => Number(m[k]);
  if (n("sends") - n("bounces") < t.insufficient_data.min_delivered)
    return d.already_extended
      ? { class: "insufficient_data", rule_id: "5.4.1b", action: "kill", respawn: null }
      : { class: "insufficient_data", rule_id: "5.4.1", action: "extend", respawn: null };
  const bench = t.channel_benchmarks[c.channel.channel_id]?.reply_rate;
  if (
    bench !== undefined &&
    d.problem_evidence >= t.wrong_channel.evidence_min &&
    n("reply_rate") < bench * t.wrong_channel.below_benchmark_share &&
    d.deliverability_ok
  ) {
    const next = t.next_channel[c.channel.channel_id];
    return {
      class: "wrong_channel",
      rule_id: "5.4.2",
      action: "spawn_next_channel",
      respawn: {
        ...(next ? { channel_id: next } : {}),
        note: "same problem × segment × route on the next channel (proposed, explore bucket)",
      },
    };
  }
  const positiveToPaid = n("positive_replies") > 0 ? n("paid") / n("positive_replies") : 0;
  if (
    bench !== undefined &&
    n("reply_rate") >= bench &&
    (positiveToPaid < t.weak_offer.positive_to_paid_max ||
      d.not_now_or_price_share >= t.weak_offer.not_now_or_price_share_min)
  )
    return {
      class: "weak_offer",
      rule_id: "5.4.3",
      action: "spawn_new_offer",
      respawn: { note: "a new offer arm (needs Archie's contract)" },
    };
  if (
    n("paid") >= 1 &&
    n("revenue_gbp") > 0 &&
    n("cost_to_serve_gbp_per_month") * 12 > t.cost_to_serve.max_share_of_revenue * n("revenue_gbp")
  )
    return {
      class: "cost_to_serve_too_high",
      rule_id: "5.4.4",
      action: "kill_route",
      respawn: { note: "a more productised route for the same problem" },
    };
  return { class: "no_demand", rule_id: "5.4.5", action: "kill", respawn: null };
}

export type Transition =
  | { kind: "stay"; reason: string }
  | { kind: "advance"; from: StageName; to: StageName | "scale"; rule: string }
  | { kind: "blocked"; from: StageName; to: StageName; why: string }
  | { kind: "extend"; from: StageName; extra_cap_gbp: number; diagnosis: Diagnosis }
  | {
      kind: "end";
      from: StageName;
      result: "failed" | "killed" | "breaker";
      rule: string;
      diagnosis: Diagnosis;
    }
  | { kind: "error"; reason: string };

/** The pure decision: given the config, the stage and its metrics, what happens now. */
export function decide(o: {
  config: OpportunityConfig;
  stage: StageName;
  metrics: Metrics;
  diagnosis: DiagnosisInputs;
  blocked: Partial<Record<StageName, string>>;
  /** Whether this opportunity's sales are linked (`salesLinkage`); no stage from distribute on without it. */
  sales: SalesLink;
  thresholds?: LifecycleConfig;
}): Transition {
  const { config: c, stage, metrics: m } = o;
  const s = c.stages[stage];
  const metrics = m as Record<string, number | boolean>;
  const t = o.thresholds ?? loadLifecycleConfig();
  const ending = (result: "failed" | "killed" | "breaker", rule: string): Transition => {
    const diagnosis = diagnoseFailure(c, m, o.diagnosis, t);
    // Only a stage that ran out (fail rule, cap, days) is extended for thin data; a kill rule (a breaker
    // count, a spend overrun) still ends it, with the diagnosis recorded.
    if (diagnosis.action === "extend" && result === "failed")
      return {
        kind: "extend",
        from: stage,
        extra_cap_gbp: Math.round(s.cap_gbp * t.insufficient_data.extend_cap_share * 100) / 100,
        diagnosis,
      };
    return { kind: "end", from: stage, result, rule, diagnosis };
  };
  try {
    for (const r of c.kill_rules)
      if (holds(r, metrics)) return ending(/^breaker\./.test(r) ? "breaker" : "killed", r);
    if (stage === "serve" && holds(c.success.scale_when, metrics))
      return o.sales.linked
        ? { kind: "advance", from: stage, to: "scale", rule: c.success.scale_when }
        : { kind: "stay", reason: `scale: ${o.sales.why}` };
    if (s.exit?.pass && holds(s.exit.pass, metrics))
      return advance(stage, s.exit.pass, o.blocked, o.sales);
    if (s.exit?.fail && holds(s.exit.fail, metrics)) return ending("failed", s.exit.fail);
    if (Number(m["stage.spent_gbp"]) >= s.cap_gbp) return ending("failed", "stage cap spent");
    if (s.max_days !== undefined && Number(m["stage.days"]) >= s.max_days)
      return s.exit?.pass
        ? ending("failed", `max_days ${s.max_days} passed`)
        : advance(stage, `max_days ${s.max_days} passed (no pass rule)`, o.blocked, o.sales);
    return { kind: "stay", reason: "no exit or kill rule holds" };
  } catch (e) {
    if (e instanceof ExprError) return { kind: "error", reason: e.message };
    throw e;
  }
}

function advance(
  from: StageName,
  rule: string,
  blocked: Partial<Record<StageName, string>>,
  sales: SalesLink,
): Transition {
  const to = NEXT[from];
  if (to !== "scale" && blocked[to]) return { kind: "blocked", from, to, why: blocked[to] };
  if (to !== "scale" && !sales.linked && (NEEDS_SALES_LINK as readonly string[]).includes(to))
    return { kind: "blocked", from, to, why: sales.why };
  return { kind: "advance", from, to, rule };
}

// ---- storage: metrics in, transition applied (stages, diagnoses, assets, the opportunity's stage)

const DAY = 86_400_000;

/** Money for the metrics: paid and revenue come from the sales ledger; the rest from the opportunity row. */
export interface MoneyInputs {
  paid: number;
  revenue_gbp: number;
  cost_to_serve_gbp_per_month: number;
  first_year_value_gbp: number;
}

/**
 * The metrics for an opportunity's current stage, computed in code from its own rows. Real rows only:
 * synthetic, holdout and dry-run touches are excluded (rule 10), unless `includeSynthetic` (smoke tests
 * and rehearsals, which never feed learning).
 */
export async function collectMetrics(
  storage: Storage,
  o: {
    opportunity_id: string;
    version: number;
    stage: StageName;
    cap_gbp: number;
    now: Date;
    money?: Partial<MoneyInputs>;
    includeSynthetic?: boolean;
  },
): Promise<{ metrics: Metrics; not_now_or_price_share: number; inbox_ids: string[] }> {
  const row = await storage.portfolio.opportunities.get(o.opportunity_id, o.version);
  if (!row) throw new Error(`no opportunity ${o.opportunity_id} v${o.version}`);
  const stages = await storage.portfolio.stages.list(o.opportunity_id, o.version);
  const first = stages[0]?.entered_at ?? o.now.toISOString();
  const current = [...stages].reverse().find((x) => x.stage === o.stage && !x.exited_at);
  const enteredAt = current?.entered_at ?? o.now.toISOString();
  const earlierSpend = stages.filter((x) => x.exited_at).reduce((a, x) => a + x.spent_gbp, 0);
  const touches = (await storage.touches.forOpportunity(o.opportunity_id)).filter(
    (t) => o.includeSynthetic || (!t.synthetic && !t.holdout && !t.dry_run),
  );
  const sent = touches.filter((t) => t.status === "sent" || t.status === "bounced");
  const replies = (await storage.replies.forTouches(sent.map((t) => t.touch_id))).filter(
    (r) => o.includeSynthetic || !r.synthetic,
  );
  const touched = (cls: string[]) =>
    new Set(replies.filter((r) => cls.includes(r.class)).map((r) => r.touch_id)).size;
  const sends = sent.length;
  const replied = touched(["positive", "question", "not_now", "opt_out", "complaint"]);
  const rate = (k: number) => (sends ? k / sends : 0);
  const inbox_ids = [...new Set(touches.map((t) => t.inbox_id).filter((x): x is string => !!x))];
  // This opportunity's own money: its linked sales (the sales ledger), never a default.
  const linked = await linkedMoney(storage, {
    opportunity_id: o.opportunity_id,
    countedTouchIds: new Set(touches.map((t) => t.touch_id)),
    ...(o.includeSynthetic ? { includeSynthetic: true } : {}),
  });
  // Spend and cost to serve come from the cost ledger (v4 Phase 5), with the same synthetic rule.
  const pnl = await opportunityPnl(storage, {
    opportunity_id: o.opportunity_id,
    asOf: o.now.toISOString(),
    ...(o.includeSynthetic ? { includeSynthetic: true } : {}),
  });
  const money: MoneyInputs = {
    paid: linked.paid,
    revenue_gbp: linked.revenue_gbp,
    cost_to_serve_gbp_per_month: pnl.cost_to_serve_gbp_per_month ?? 0,
    first_year_value_gbp: 0,
    ...o.money,
  };
  const spent = pnl.total_cost_gbp;
  const days = (from: string) => Math.floor((o.now.getTime() - Date.parse(from)) / DAY);
  const metrics: Metrics = {
    sends,
    replies: replied,
    positive_replies: touched(["positive"]),
    opt_outs: touched(["opt_out"]),
    complaints: touched(["complaint"]),
    bounces: sent.filter((t) => t.status === "bounced").length,
    paid: money.paid,
    reply_rate: rate(replied),
    positive_rate: rate(touched(["positive"])),
    opt_out_rate: rate(touched(["opt_out"])),
    complaint_rate: rate(touched(["complaint"])),
    spent_gbp: spent,
    revenue_gbp: money.revenue_gbp,
    margin_per_gbp: spent > 0 ? (money.revenue_gbp - spent) / spent : 0,
    cac_gbp: money.paid > 0 ? spent / money.paid : 0,
    first_year_value_gbp: money.first_year_value_gbp,
    cost_to_serve_gbp_per_month: money.cost_to_serve_gbp_per_month,
    days_since_start: days(first),
    days_in_stage: days(enteredAt),
    "stage.spent_gbp": Math.max(0, Math.round((spent - earlierSpend) * 100) / 100),
    "stage.cap_gbp": o.cap_gbp,
    "stage.passed": false,
    "stage.days": days(enteredAt),
    "breaker.tripped_count_7d": await storage.guardrails.breakers.countSince({
      since: new Date(o.now.getTime() - 7 * DAY).toISOString(),
      opportunity_id: o.opportunity_id,
      inbox_ids,
    }),
  };
  const notNow = touched(["not_now"]);
  return { metrics, not_now_or_price_share: replied ? notNow / replied : 0, inbox_ids };
}

/** Writes an exit's assets: every kind the config expects, as this opportunity's (or reused). */
async function writeAssets(storage: Storage, c: OpportunityConfig, synthetic: boolean) {
  for (const kind of c.assets_expected) {
    const ref = `${c.route.route_id}×${c.channel.channel_id}/${c.segment.market}/${kind}`;
    await storage.portfolio.assets.record({
      asset_id: (await sha256Hex(`asset|${kind}|${ref}`)).slice(0, 32),
      kind,
      ref,
      market: c.segment.market,
      region: c.segment.region,
      opportunity_id: c.opportunity_id,
      synthetic,
    });
  }
}

/**
 * Applies a transition. Idempotent per stage visit: a stage row is exited once, a diagnosis id is derived
 * from the stage visit, assets are one row per kind + ref.
 */
export async function applyTransition(
  storage: Storage,
  o: {
    config: OpportunityConfig;
    stage: StageName;
    transition: Transition;
    metrics: Metrics;
    diagnosisInputs: DiagnosisInputs;
    now: Date;
    synthetic: boolean;
  },
): Promise<void> {
  const { config: c, transition: t } = o;
  if (t.kind === "stay" || t.kind === "blocked" || t.kind === "error") return;
  // The hard precondition, checked here at the write, from storage, whatever the caller decided.
  if (t.kind === "advance" && (NEEDS_SALES_LINK as readonly string[]).includes(t.to)) {
    const sales = await salesLinkage(storage, c.opportunity_id, c.version);
    if (!sales.linked) throw new Error(`${c.opportunity_id} can't enter ${t.to}: ${sales.why}`);
  }
  const at = o.now.toISOString();
  const stages = await storage.portfolio.stages.list(c.opportunity_id, c.version);
  const visit = [...stages].reverse().find((x) => x.stage === o.stage && !x.exited_at);
  if (!visit) throw new Error(`${c.opportunity_id} isn't in ${o.stage}`);
  const evidence = { metrics: o.metrics, transition: t };
  const diagnosis = t.kind === "extend" || t.kind === "end" ? t.diagnosis : null;
  if (diagnosis)
    await storage.portfolio.diagnoses.add({
      diagnosis_id: (
        await sha256Hex(canonicalJson([c.opportunity_id, c.version, o.stage, visit.entered_at]))
      ).slice(0, 32),
      opportunity_id: c.opportunity_id,
      version: c.version,
      stage: o.stage,
      class: diagnosis.class,
      rule_id: diagnosis.rule_id,
      inputs: { metrics: o.metrics, ...o.diagnosisInputs, action: diagnosis.action },
      respawn_opportunity_id: null, // a respawn is only ever a proposal for Archie's contract
      synthetic: o.synthetic,
      at,
    });
  if (t.kind === "extend") {
    // Close this visit and open an extension of the same stage, with up to 50% more cap.
    await storage.portfolio.stages.exit({
      ...visit,
      exited_at: at,
      spent_gbp: Number(o.metrics["stage.spent_gbp"]),
      exit_result: "failed",
      evidence,
    });
    await storage.portfolio.stages.enter({
      opportunity_id: c.opportunity_id,
      version: c.version,
      stage: o.stage,
      entered_at: new Date(o.now.getTime() + 1).toISOString(),
      cap_gbp: t.extra_cap_gbp,
    });
    await writeAssets(storage, c, o.synthetic);
    return;
  }
  await storage.portfolio.stages.exit({
    ...visit,
    exited_at: at,
    spent_gbp: Number(o.metrics["stage.spent_gbp"]),
    exit_result: t.kind === "advance" ? "passed" : t.result,
    evidence,
  });
  await writeAssets(storage, c, o.synthetic);
  if (t.kind === "end") {
    await storage.portfolio.opportunities.setStage(c.opportunity_id, c.version, "killed", "killed");
    return;
  }
  if (t.to === "scale") {
    await storage.portfolio.opportunities.setStage(c.opportunity_id, c.version, "scale", "scaled");
    return;
  }
  await storage.portfolio.stages.enter({
    opportunity_id: c.opportunity_id,
    version: c.version,
    stage: t.to,
    entered_at: new Date(o.now.getTime() + 1).toISOString(),
    cap_gbp: c.stages[t.to].cap_gbp,
  });
  await storage.portfolio.opportunities.setStage(c.opportunity_id, c.version, t.to);
}

/** Starts the lifecycle at the smoke test (after signing). Idempotent. */
export async function startLifecycle(storage: Storage, c: OpportunityConfig, now: Date) {
  const stages = await storage.portfolio.stages.list(c.opportunity_id, c.version);
  if (stages.length) return;
  await storage.portfolio.stages.enter({
    opportunity_id: c.opportunity_id,
    version: c.version,
    stage: "smoke_test",
    entered_at: now.toISOString(),
    cap_gbp: c.stages.smoke_test.cap_gbp,
  });
  await storage.portfolio.opportunities.setStage(
    c.opportunity_id,
    c.version,
    "smoke_test",
    "running",
  );
}

/**
 * One lifecycle tick for one opportunity: collect metrics, decide, apply. Returns the transition (the
 * digest and the Needs-you queue show it). Never acts on an opportunity that isn't running.
 */
export async function lifecycleTick(
  storage: Storage,
  o: {
    config: OpportunityConfig;
    now: Date;
    blocked: Partial<Record<StageName, string>>;
    problem_evidence: number;
    money?: Partial<MoneyInputs>;
    synthetic?: boolean;
    thresholds?: LifecycleConfig;
  },
): Promise<Transition> {
  const c = o.config;
  const row = await storage.portfolio.opportunities.get(c.opportunity_id, c.version);
  if (!row || row.status !== "running")
    return { kind: "stay", reason: `opportunity is ${row?.status ?? "missing"}` };
  const stage = row.stage as StageName;
  if (!(stage in c.stages)) return { kind: "stay", reason: `stage ${row.stage} has no exit rules` };
  const visits = (await storage.portfolio.stages.list(c.opportunity_id, c.version)).filter(
    (x) => x.stage === stage,
  );
  const open = visits.find((x) => !x.exited_at);
  // The opportunity's money columns, from the ledgers (real money only), before anything reads them.
  await syncOpportunityMoney(storage, {
    opportunity_id: c.opportunity_id,
    version: c.version,
    now: o.now,
  });
  const { metrics, not_now_or_price_share } = await collectMetrics(storage, {
    opportunity_id: c.opportunity_id,
    version: c.version,
    stage,
    cap_gbp: (open?.cap_gbp ?? c.stages[stage].cap_gbp) as number,
    now: o.now,
    ...(o.money ? { money: o.money } : {}),
    includeSynthetic: o.synthetic ?? false,
  });
  const diagnosisInputs: DiagnosisInputs = {
    problem_evidence: o.problem_evidence,
    deliverability_ok: metrics["breaker.tripped_count_7d"] === 0,
    not_now_or_price_share,
    already_extended: visits.length > 1,
  };
  const transition = decide({
    config: c,
    stage,
    metrics,
    diagnosis: diagnosisInputs,
    blocked: o.blocked,
    sales: await salesLinkage(storage, c.opportunity_id, c.version),
    ...(o.thresholds ? { thresholds: o.thresholds } : {}),
  });
  await applyTransition(storage, {
    config: c,
    stage,
    transition,
    metrics,
    diagnosisInputs,
    now: o.now,
    synthetic: o.synthetic ?? false,
  });
  return transition;
}
