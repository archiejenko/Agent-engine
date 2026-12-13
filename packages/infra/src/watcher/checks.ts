import { loadGuardrailsConfig, type WatcherConfig } from "@ae/config";
import type { GuardrailsConfig } from "@ae/contracts";
import { evaluateBreakers, type FixTarget, type GuardEvent } from "@ae/guardrails";
import type { Storage } from "@ae/storage";
import type { Finding } from "../incidents.ts";

/**
 * Core build Phase 5: the watcher's checks. Plain database reads and arithmetic, NO model call (Archie,
 * 2026-12-13): this module doesn't take a ModelClient at all, and an architecture test keeps it that way.
 * It only reads; it opens nothing and changes nothing. The runner (./run.ts) turns findings into incidents.
 *
 * The checks (plan §2.6, §4.5, plus Archie's decision 2):
 * 1. failed runs and runs stalled past their expected time;
 * 2. bounce rate per campaign over 3% (and per inbox per hour), reusing the breaker rules;
 * 3. opt-out spike and complaint rate (breaker rules), and the negative-reply trend;
 * 4. spend velocity against the trailing average;
 * 5. tickets blocked for more than 24 hours;
 * 6. integration errors (keys failing, unresolved dead letters);
 * 7. Smartlead campaign status that doesn't match the engine's.
 */
export interface WatchFinding extends Finding {
  /** What a fix would act on (campaign, inbox or domain). */
  target?: FixTarget;
  /**
   * "once": a one-off event (a failed run): never raised again once an incident exists for it, open or
   * closed. "while_open": a condition (a high bounce rate): one open incident at a time.
   */
  dedupe: "once" | "while_open";
}

const MIN = 60_000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;

const median = (xs: number[]) => {
  if (!xs.length) return null;
  const s = [...xs].sort((a, b) => a - b);
  const m = Math.floor(s.length / 2);
  return s.length % 2 ? (s[m] as number) : ((s[m - 1] as number) + (s[m] as number)) / 2;
};
const pct = (x: number) => `${(x * 100).toFixed(1)}%`;

/** Whether a check is still in its record-only week (no Telegram yet). Pure. */
export function recordOnly(check: string, now: Date, cfg: WatcherConfig): boolean {
  if (!cfg.record_only_checks.includes(check)) return false;
  const until = Date.parse(`${cfg.record_only_from}T00:00:00.000Z`) + cfg.record_only_days * DAY;
  return now.getTime() < until;
}

export async function runChecks(
  storage: Storage,
  o: {
    now: Date;
    cfg: WatcherConfig;
    includeSynthetic: boolean;
    synthetic: boolean;
    breakers?: GuardrailsConfig["breakers"];
  },
): Promise<WatchFinding[]> {
  const { now, cfg, includeSynthetic: inc, synthetic } = o;
  const iso = (ms: number) => new Date(ms).toISOString();
  const t = now.getTime();
  const out: WatchFinding[] = [];
  const add = (f: Omit<WatchFinding, "synthetic" | "alert">) =>
    out.push({ ...f, synthetic, alert: !recordOnly(f.check, now, cfg) });

  // 1. Failed and stalled runs.
  for (const r of await storage.watcherReads.failedSince(
    iso(t - cfg.failed_runs.lookback_hours * HOUR),
    inc,
  ))
    add({
      key: `failed_run:${r.run_id}`,
      check: "failed_run",
      title: `Run ${r.run_id} (${r.graph_id}) failed`,
      summary: `The ${r.agent ?? "unassigned"} run of ${r.graph_id} failed at ${r.ended_at}: ${(r.error ?? "no error recorded").slice(0, 300)}.`,
      evidence: [{ ...r }],
      dedupe: "once",
    });
  const byAgent = new Map<string, number[]>();
  for (const x of await storage.watcherReads.finishedDurations(inc))
    byAgent.set(x.agent ?? "", [...(byAgent.get(x.agent ?? "") ?? []), x.ms]);
  const minMs = cfg.stalled_runs.min_minutes * MIN;
  for (const r of await storage.watcherReads.runningSince(iso(t - minMs), inc)) {
    const m = median(byAgent.get(r.agent ?? "") ?? []);
    const limit = Math.max(minMs, (m ?? 0) * cfg.stalled_runs.median_multiple);
    const ran = t - Date.parse(r.started_at);
    if (ran <= limit) continue;
    add({
      key: `stalled_run:${r.run_id}`,
      check: "stalled_run",
      title: `Run ${r.run_id} (${r.graph_id}) looks stalled`,
      summary: `Running for ${Math.round(ran / MIN)} minutes; the limit is ${Math.round(limit / MIN)} (${cfg.stalled_runs.median_multiple}× the ${r.agent ?? "unassigned"} median${m === null ? ", no history yet" : ` of ${Math.round(m / MIN)} min`}, at least ${cfg.stalled_runs.min_minutes}).`,
      evidence: [
        { ...r, running_minutes: Math.round(ran / MIN), limit_minutes: Math.round(limit / MIN) },
      ],
      dedupe: "once",
    });
  }

  // 2 and 3. Bounces, opt-outs and complaints through the existing breaker rules.
  const since = iso(t - cfg.sends_lookback_days * DAY);
  const inboxes = await storage.guardrails.inboxes.list();
  const domainOf = new Map(inboxes.map((i) => [i.inbox_id, i.domain]));
  const sends = await storage.watcherReads.sendsSince(since, inc);
  const replies = await storage.watcherReads.repliesSince(since, inc);
  const opp = (id: string | null, v: number | null) => `${id}@${v}`;
  const events: GuardEvent[] = [];
  for (const s of sends)
    events.push({
      kind: "send",
      opportunity: opp(s.opportunity_id, s.version),
      inbox_id: s.inbox_id ?? "",
      domain: domainOf.get(s.inbox_id ?? "") ?? "",
      at: s.sent_at,
    });
  for (const r of replies) {
    if (!r.opportunity_id) continue;
    const o2 = opp(r.opportunity_id, r.version);
    const domain = domainOf.get(r.inbox_id ?? "") ?? "";
    if (r.class === "bounce")
      events.push({
        kind: "bounce",
        opportunity: o2,
        inbox_id: r.inbox_id ?? "",
        domain,
        hard: true,
        at: r.received_at,
      });
    else if (r.class === "opt_out")
      events.push({ kind: "opt_out", opportunity: o2, at: r.received_at });
    else if (r.class === "complaint")
      events.push({ kind: "complaint", opportunity: o2, domain, at: r.received_at });
  }
  const bcfg = o.breakers ?? loadGuardrailsConfig().breakers;
  for (const trip of evaluateBreakers(events, now.toISOString(), bcfg)) {
    if (trip.kind === "bounce_spike" && trip.opportunity)
      add({
        key: `bounce_rate:${trip.opportunity}`,
        check: "bounce_rate",
        title: `Bounce rate over ${pct(bcfg.bounce_spike.max_rate)} on campaign ${trip.opportunity}`,
        summary: `${trip.evidence.hard_bounces} hard bounces in the last ${trip.evidence.sends} sends (${pct(Number(trip.evidence.hard_bounces) / Number(trip.evidence.sends))}); the limit is ${pct(bcfg.bounce_spike.max_rate)}.`,
        evidence: [{ ...trip.evidence, opportunity: trip.opportunity }],
        target: { opportunity: trip.opportunity },
        dedupe: "while_open",
      });
    else if (trip.kind === "bounce_spike" && trip.inbox_id)
      add({
        key: `bounce_inbox:${trip.inbox_id}`,
        check: "bounce_inbox",
        title: `Hard bounces spiking on inbox ${trip.inbox_id}`,
        summary: `${trip.evidence.hard_bounces_last_hour} hard bounces in the last hour (limit ${bcfg.bounce_spike.per_inbox_per_hour}).`,
        evidence: [{ ...trip.evidence, inbox_id: trip.inbox_id }],
        target: { inbox_id: trip.inbox_id },
        dedupe: "while_open",
      });
    else if (trip.kind === "opt_out_spike" && trip.opportunity)
      add({
        key: `opt_out_spike:${trip.opportunity}`,
        check: "opt_out_spike",
        title: `Unsubscribe spike on campaign ${trip.opportunity}`,
        summary: `${trip.evidence.opt_outs} opt-outs in the last ${trip.evidence.sends} sends (limit ${pct(bcfg.opt_out_spike.max_rate)}).`,
        evidence: [{ ...trip.evidence, opportunity: trip.opportunity }],
        target: { opportunity: trip.opportunity },
        dedupe: "while_open",
      });
    else if (trip.kind === "complaint_rate" && trip.domain)
      add({
        key: `complaint_rate:${trip.domain}`,
        check: "complaint_rate",
        title: `Complaint rate too high on ${trip.domain}`,
        summary: `${trip.evidence.complaints} complaints for ${trip.evidence.sends} sends over ${bcfg.complaint_rate.window_days} days (limit ${pct(bcfg.complaint_rate.max_rate)}).`,
        evidence: [{ ...trip.evidence, domain: trip.domain }],
        target: { domain: trip.domain },
        dedupe: "while_open",
      });
  }
  // Negative-reply trend: the share of negative replies in the latest window against the one before.
  const w = cfg.negative_trend.window;
  const counted = replies.filter((r) => r.class !== "auto_reply" && r.class !== "bounce");
  if (counted.length >= 2 * w) {
    const neg = (xs: typeof counted) =>
      xs.filter((r) => cfg.negative_trend.classes.includes(r.class)).length / xs.length;
    const latest = counted.slice(-w);
    const before = counted.slice(-2 * w, -w);
    const rise = (neg(latest) - neg(before)) * 100;
    if (rise >= cfg.negative_trend.rise_points)
      add({
        key: "negative_trend",
        check: "negative_trend",
        title: "Negative replies are rising",
        summary: `${pct(neg(latest))} of the last ${w} replies were ${cfg.negative_trend.classes.join(" or ")}, up from ${pct(neg(before))} in the ${w} before (alert at +${cfg.negative_trend.rise_points} points).`,
        evidence: [
          { window: w, latest_share: neg(latest), previous_share: neg(before) },
          { latest_reply_ids: latest.map((r) => r.reply_id) },
        ],
        dedupe: "while_open",
      });
  }

  // 4. Spend velocity: the last full hour against the trailing hourly average.
  const sv = cfg.spend_velocity;
  const hourNow = now.toISOString().slice(0, 13);
  const lastHour = new Date(t - HOUR).toISOString().slice(0, 13);
  const hours = await storage.watcherReads.spendByHour(
    iso(t - (sv.trailing_days * DAY + 2 * HOUR)),
    inc,
  );
  const recent = hours
    .filter((h) => h.hour === lastHour || h.hour === hourNow)
    .reduce((a, h) => a + h.gbp, 0);
  const trailing = hours.filter((h) => h.hour < lastHour).reduce((a, h) => a + h.gbp, 0);
  const avg = trailing / (sv.trailing_days * 24);
  if (recent > sv.min_gbp && recent > sv.multiple * avg)
    add({
      key: "spend_velocity",
      check: "spend_velocity",
      title: "Spending much faster than usual",
      summary: `£${recent.toFixed(2)} in the last hour or so against a ${sv.trailing_days}-day average of £${avg.toFixed(2)} an hour (alert above ${sv.multiple}× and £${sv.min_gbp.toFixed(2)}).`,
      evidence: [
        { recent_gbp: Number(recent.toFixed(4)), trailing_hourly_gbp: Number(avg.toFixed(4)) },
      ],
      dedupe: "while_open",
    });

  // 5. Tickets blocked for more than a day.
  for (const b of await storage.watcherReads.blockedSince(
    iso(t - cfg.blocked_tickets.hours * HOUR),
    inc,
  ))
    add({
      key: `blocked_ticket:${b.ticket_id}`,
      check: "blocked_ticket",
      title: `Ticket blocked for over ${cfg.blocked_tickets.hours} hours: ${b.title}`.slice(0, 200),
      summary: `Blocked since ${b.updated_at}.`,
      evidence: [{ ...b }],
      dedupe: "while_open",
    });

  // 6. Integration errors.
  for (const k of await storage.keyRegistry.failing())
    add({
      key: `key_failing:${k.name}`,
      check: "integration_error",
      title: `Key ${k.name} is failing`,
      summary: `Last error: ${(k.last_error ?? "unknown").slice(0, 200)}. The playbooks that use it are paused until it works again.`,
      evidence: [
        { name: k.name, status: k.status, last_error: k.last_error, updated_at: k.updated_at },
      ],
      dedupe: "while_open",
    });
  for (const dl of await storage.deadLetters.list({ open: true, limit: 50 }))
    add({
      key: `dead_letter:${dl.id}`,
      check: "integration_error",
      title: `A ${dl.queue} job failed after ${dl.attempts} attempts`,
      summary: `Error: ${(dl.error ?? "unknown").slice(0, 300)}.`,
      evidence: [
        { id: dl.id, queue: dl.queue, attempts: dl.attempts, error: dl.error, at: dl.received_at },
      ],
      dedupe: "once",
    });

  // 7. Engine vs Smartlead campaign status (Archie's decision 2). The provider sweep corrects and
  // raises these as it sees them; this catches one whose correction didn't stick.
  for (const c of await storage.providerCampaigns.list()) {
    if (!c.observed_status || (!inc && c.synthetic)) continue;
    const sending = !["DRAFTED", "PAUSED", "STOPPED", "COMPLETED", "ARCHIVED"].includes(
      c.observed_status.toUpperCase(),
    );
    const ok = c.engine_status === "active" ? c.observed_status === "ACTIVE" : !sending;
    if (ok) continue;
    add({
      key: `campaign_status_mismatch:${c.campaign_id}`,
      check: "campaign_status_mismatch",
      title: `Smartlead campaign ${c.campaign_id} status mismatch`,
      summary: `The engine has it as ${c.engine_status}; Smartlead last reported ${c.observed_status} (${c.observed_at}).`,
      evidence: [{ ...c, checks: undefined }],
      priority: "urgent",
      dedupe: "while_open",
    });
  }
  return out;
}
