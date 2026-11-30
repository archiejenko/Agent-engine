import { loadDecisionsConfig, loadGuardrailsConfig } from "@ae/config";
import type { BreakerKind, GuardrailsConfig, Market } from "@ae/contracts";
import type { Storage } from "@ae/storage";
import { recordAudit, sha256Hex } from "./audit.ts";
import { guardrailBundleHash } from "./bundle.ts";

/**
 * Circuit breakers (PLAN.md §6.3). `evaluateBreakers` is a pure function over the event stream: same
 * events + config → same trips. `applyTrips` pauses what a trip names, records it, writes the audit log
 * and opens ONE decision for Archie whose safe default is "stay paused" (rules 18–19). A breaker never
 * resumes anything itself.
 */

export type GuardEvent =
  | { kind: "send"; opportunity: string; inbox_id: string; domain: string; at: string }
  | {
      kind: "bounce";
      opportunity: string;
      inbox_id: string;
      domain: string;
      hard: boolean;
      at: string;
    }
  | { kind: "complaint"; opportunity: string; domain: string; at: string }
  | { kind: "opt_out"; opportunity: string; at: string }
  | {
      kind: "spend";
      opportunity: string;
      stage: string;
      stage_spent_gbp: number;
      stage_cap_gbp: number;
      day_spent_gbp: number;
      day_forecast_gbp: number;
      at: string;
    }
  | { kind: "fetch_batch"; source_id: string; records: number; invalid: number; at: string }
  | { kind: "verify"; opportunity: string; node_id: string; passed: boolean; at: string }
  | { kind: "inbox_count"; inbox_id: string; sent_today: number; limit: number; at: string };

export interface Trip {
  kind: BreakerKind;
  /** `opportunity_id@version` when the trip names an opportunity. */
  opportunity: string | null;
  inbox_id: string | null;
  source_id: string | null;
  domain: string | null;
  evidence: Record<string, number | string>;
}

/** Rates on fewer sends than this are noise; the per-hour bounce count and complaints still apply. */
const MIN_SENDS_FOR_RATE = 20;
const HOUR = 3_600_000;
const DAY = 86_400_000;

const by = <T, K extends string>(xs: T[], key: (x: T) => K) => {
  const m = new Map<K, T[]>();
  for (const x of xs) m.set(key(x), [...(m.get(key(x)) ?? []), x]);
  return m;
};

export function evaluateBreakers(
  events: GuardEvent[],
  now: string,
  cfg: GuardrailsConfig["breakers"] = loadGuardrailsConfig().breakers,
): Trip[] {
  const t = Date.parse(now);
  const trips: Trip[] = [];
  const trip = (
    x: Omit<Trip, "opportunity" | "inbox_id" | "source_id" | "domain"> & Partial<Trip>,
  ) => trips.push({ opportunity: null, inbox_id: null, source_id: null, domain: null, ...x });
  const ev = <K extends GuardEvent["kind"]>(k: K) =>
    events.filter((e): e is Extract<GuardEvent, { kind: K }> => e.kind === k);
  const sends = ev("send");

  // Bounce spike: hard bounces over the last `window_sends` sends of an opportunity, or per inbox per hour.
  for (const [opp, s] of by(sends, (e) => e.opportunity)) {
    const window = s.slice(-cfg.bounce_spike.window_sends);
    const since = window[0]?.at ?? now;
    const hard = ev("bounce").filter(
      (b) => b.opportunity === opp && b.hard && b.at >= since,
    ).length;
    if (window.length >= MIN_SENDS_FOR_RATE && hard / window.length > cfg.bounce_spike.max_rate)
      trip({
        kind: "bounce_spike",
        opportunity: opp,
        evidence: { hard_bounces: hard, sends: window.length },
      });
  }
  for (const [inbox, b] of by(
    ev("bounce").filter((x) => x.hard && t - Date.parse(x.at) <= HOUR),
    (e) => e.inbox_id,
  ))
    if (b.length > cfg.bounce_spike.per_inbox_per_hour)
      trip({
        kind: "bounce_spike",
        inbox_id: inbox,
        evidence: { hard_bounces_last_hour: b.length },
      });

  // Complaints per sending domain over the window: trips before the providers' 0.1% line.
  const windowStart = t - cfg.complaint_rate.window_days * DAY;
  for (const [domain, c] of by(
    ev("complaint").filter((x) => Date.parse(x.at) >= windowStart),
    (e) => e.domain,
  )) {
    const n = sends.filter((s) => s.domain === domain && Date.parse(s.at) >= windowStart).length;
    const rate = c.length / Math.max(n, 1);
    if (rate >= cfg.complaint_rate.max_rate)
      trip({
        kind: "complaint_rate",
        domain,
        evidence: { complaints: c.length, sends: n, rate: Number(rate.toFixed(5)) },
      });
  }

  // Opt-out spike over the last `window_sends` sends of an opportunity.
  for (const [opp, s] of by(sends, (e) => e.opportunity)) {
    const window = s.slice(-cfg.opt_out_spike.window_sends);
    const since = window[0]?.at ?? now;
    const outs = ev("opt_out").filter((o) => o.opportunity === opp && o.at >= since).length;
    if (window.length >= MIN_SENDS_FOR_RATE && outs / window.length > cfg.opt_out_spike.max_rate)
      trip({
        kind: "opt_out_spike",
        opportunity: opp,
        evidence: { opt_outs: outs, sends: window.length },
      });
  }

  // Spend overrun: a stage past its cap, or a day past forecast × multiple. Latest event per opportunity.
  for (const [opp, s] of by(ev("spend"), (e) => e.opportunity)) {
    const last = s[s.length - 1];
    if (!last) continue;
    if (last.stage_spent_gbp > last.stage_cap_gbp)
      trip({
        kind: "spend_overrun",
        opportunity: opp,
        evidence: {
          stage: last.stage,
          spent_gbp: last.stage_spent_gbp,
          cap_gbp: last.stage_cap_gbp,
        },
      });
    else if (last.day_spent_gbp > last.day_forecast_gbp * cfg.spend_overrun.forecast_multiple)
      trip({
        kind: "spend_overrun",
        opportunity: opp,
        evidence: { day_spent_gbp: last.day_spent_gbp, forecast_gbp: last.day_forecast_gbp },
      });
  }

  // Source schema drift: too many records in a batch failing validation.
  for (const f of ev("fetch_batch"))
    if (f.records > 0 && f.invalid / f.records > cfg.schema_drift.max_invalid_rate)
      trip({
        kind: "schema_drift",
        source_id: f.source_id,
        evidence: { invalid: f.invalid, records: f.records },
      });

  // Verifier collapse: a writing node's pass rate over its last `window` checks.
  for (const [k, v] of by(ev("verify"), (e) => `${e.opportunity}|${e.node_id}`)) {
    const window = v.slice(-cfg.verifier_collapse.window);
    if (window.length < cfg.verifier_collapse.window) continue;
    const rate = window.filter((x) => x.passed).length / window.length;
    if (rate < cfg.verifier_collapse.min_pass_rate) {
      const [opp, node] = k.split("|") as [string, string];
      trip({
        kind: "verifier_collapse",
        opportunity: opp,
        evidence: { node_id: node, pass_rate: Number(rate.toFixed(3)), checks: window.length },
      });
    }
  }

  // An inbox at its warm-up limit stops for the day (no decision).
  for (const i of ev("inbox_count"))
    if (i.sent_today >= i.limit)
      trip({
        kind: "inbox_daily_limit",
        inbox_id: i.inbox_id,
        evidence: { sent_today: i.sent_today, limit: i.limit },
      });

  return trips;
}

const LABEL: Record<BreakerKind, string> = {
  bounce_spike: "Bounce spike",
  complaint_rate: "Spam complaints near the limit",
  opt_out_spike: "Opt-out spike",
  spend_overrun: "Spend over its cap",
  schema_drift: "A source changed its data",
  verifier_collapse: "The fact checker is failing drafts",
  inbox_daily_limit: "Inbox at today's limit",
};

export interface Applied {
  trip_id: string;
  kind: BreakerKind;
  paused: string[];
  decision_id: string | null;
}

/**
 * Pause, record, audit, and (except the daily inbox limit) ask Archie. Idempotent per trip per day: the
 * same breaker on the same target doesn't open a second decision the same day.
 */
export async function applyTrips(
  storage: Storage,
  trips: Trip[],
  o: { now: string; market: Market; synthetic: boolean },
): Promise<Applied[]> {
  const out: Applied[] = [];
  const bundle = await guardrailBundleHash();
  const dcfg = loadDecisionsConfig();
  for (const tr of trips) {
    const target = tr.opportunity ?? tr.inbox_id ?? tr.source_id ?? tr.domain ?? "global";
    const trip_id = (await sha256Hex(`${tr.kind}|${target}|${o.now.slice(0, 10)}`)).slice(0, 32);
    const paused: string[] = [];
    if (tr.opportunity) {
      const [id, v] = tr.opportunity.split("@") as [string, string];
      await storage.portfolio.opportunities.setStatus(id, Number(v), "paused");
      paused.push(`opportunity ${tr.opportunity}`);
    }
    if (tr.inbox_id && tr.kind !== "inbox_daily_limit") {
      await storage.guardrails.inboxes.setHealth(tr.inbox_id, "paused", 0);
      paused.push(`inbox ${tr.inbox_id}`);
    }
    if (tr.domain)
      for (const i of await storage.guardrails.inboxes.list())
        if (i.domain === tr.domain) {
          await storage.guardrails.inboxes.setHealth(i.inbox_id, "paused", 0);
          paused.push(`inbox ${i.inbox_id}`);
        }
    if (tr.source_id) {
      await storage.vault.sources.setHealth(tr.source_id, "schema_drift");
      paused.push(`source ${tr.source_id}`);
    }
    let decision_id: string | null = null;
    if (tr.kind !== "inbox_daily_limit") {
      const d = await storage.decisions.open({
        type: "breaker",
        source_ref: `breaker:${trip_id}`,
        summary: `${LABEL[tr.kind]}: paused ${paused.join(", ") || target}. It stays paused until you resume it.`,
        money_at_stake_gbp: 0,
        money_kind: "none",
        options: [
          {
            key: "stay_paused",
            label: "Keep it paused",
            effect: "Nothing sends or spends. You can look into it first.",
          },
          {
            key: "resume",
            label: "Resume",
            effect: "Sending starts again under the same limits and checks.",
          },
        ],
        recommended: "stay_paused",
        safe_default: "stay_paused",
        deadline: new Date(
          Date.parse(o.now) + (dcfg.deadline_hours.breaker ?? 72) * 3_600_000,
        ).toISOString(),
        context: { kind: tr.kind, evidence: tr.evidence, paused },
        synthetic: o.synthetic,
      });
      decision_id = d.id;
    }
    await storage.guardrails.breakers.trip({
      trip_id,
      kind: tr.kind,
      opportunity_id: tr.opportunity,
      inbox_id: tr.inbox_id,
      source_id: tr.source_id,
      domain: tr.domain,
      evidence: tr.evidence,
      decision_id,
      synthetic: o.synthetic,
      at: o.now,
    });
    await recordAudit(storage, {
      at: o.now,
      actor: "system",
      action: `breaker:${tr.kind}`,
      opportunity_id: tr.opportunity,
      touch_id: null,
      recipient: null,
      basis: null,
      source_ids: tr.source_id ? [tr.source_id] : [],
      fact_ids: [],
      compliance_pack: null,
      guardrail_hash: bundle,
      effect_key: null,
      market: o.market,
      dry_run: true,
      synthetic: o.synthetic,
    });
    out.push({ trip_id, kind: tr.kind, paused, decision_id });
  }
  return out;
}
