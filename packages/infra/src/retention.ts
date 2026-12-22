import {
  type DecisionsConfig,
  loadGuardrailsConfig,
  loadRetentionConfig,
  type RetentionConfig,
} from "@ae/config";
import { SIMPLE_TARGETS, type SimpleTarget, type Storage } from "@ae/storage";

/**
 * The daily data retention job (Archie, 2026-12-22; docs/plans/data-retention.md).
 *
 * After its period (config: packages/config/src/retention.json, all periods ASSUMED), everything that links
 * a person to our outreach is wiped: found emails and email checks (source fetches, contacts), contacts'
 * personal details, message text (outbox, mailbox, run log), notes on drafts, webhook payloads and letter
 * PDFs. Suppressions are kept forever and Companies House facts are never wiped (no statement names them).
 *
 * Until Archie approves the "data_retention" decision card, every run is a DRY RUN: it only counts what
 * it would wipe, records that on the runtime status, and keeps the card open with today's numbers. The
 * safe default is "don't run" (rule 19) and a defaulted card is never an approval. Once approved, each
 * daily run (from run_hour_utc) wipes in batches; a run that stops early carries on the next day.
 */
export const RETENTION = {
  type: "data_retention",
  ref: "data_retention:first_run",
  approved: "data_retention:approved",
  last: "data_retention:last_run",
} as const;

export interface RetentionLine {
  target: SimpleTarget | "contacts" | "source_fetches";
  /** The period, in plain words (e.g. "730 days"). */
  keep: string;
  /** Rows past their period still holding personal data (a lower bound when `more` is true). */
  due: number;
  wiped: number;
  /** True when the scan stopped at its batch limit: there may be more. */
  more: boolean;
}
export interface RetentionReport {
  mode: "dry_run" | "applied";
  at: string;
  day: string;
  periods_assumed: boolean;
  lines: RetentionLine[];
  total_due: number;
  total_wiped: number;
}

const DAY = 86_400_000;
const before = (now: Date, days: number) => new Date(now.getTime() - days * DAY).toISOString();

/** One pass over every target. With `apply` false it only counts. */
export async function retentionPass(
  storage: Storage,
  o: { now: Date; apply: boolean; cfg?: RetentionConfig },
): Promise<RetentionReport> {
  const cfg = o.cfg ?? loadRetentionConfig();
  // A contact's details must outlive the send cooldown, or a re-found person could look new too soon.
  const cooldown = loadGuardrailsConfig().cooldown_days;
  if (cfg.contacts.after_last_touch_days <= cooldown)
    throw new Error(
      `retention.json: contacts.after_last_touch_days (${cfg.contacts.after_last_touch_days}) must be longer than the ${cooldown}-day send cooldown`,
    );
  const nowIso = o.now.toISOString();
  const { batch_size: size, max_batches_per_target: maxBatches } = cfg;
  const lines: RetentionLine[] = [];

  for (const target of SIMPLE_TARGETS) {
    const days = cfg.keep_days[target];
    const cutoff = before(o.now, days);
    const due = await storage.retention.count(target, cutoff);
    let wiped = 0;
    if (o.apply)
      for (let i = 0; i < maxBatches; i++) {
        const n = await storage.retention.wipe(target, cutoff, size);
        wiped += n;
        if (n < size) break;
      }
    lines.push({ target, keep: `${days} days`, due, wiped, more: o.apply && wiped < due });
  }

  // Source fetches: each source's own retain_days (sources.json); sources without one aren't touched.
  {
    const due = await storage.retention.fetchCount(nowIso);
    let wiped = 0;
    if (o.apply)
      for (let i = 0; i < maxBatches; i++) {
        const n = await storage.retention.wipeFetches(nowIso, size);
        wiped += n;
        if (n < size) break;
      }
    lines.push({
      target: "source_fetches",
      keep: "the source's retain_days",
      due,
      wiped,
      more: o.apply && wiped < due,
    });
  }

  // Contacts: never contacted → after never_contacted_days from when they were found; contacted → after
  // after_last_touch_days from the latest touch. Touches live in another database, so this is two reads.
  {
    const { never_contacted_days: found, after_last_touch_days: touched } = cfg.contacts;
    const foundCutoff = before(o.now, found);
    const touchCutoff = before(o.now, touched);
    let cursor = "";
    let due = 0;
    let wiped = 0;
    let more = false;
    for (let i = 0; ; i++) {
      if (i >= maxBatches) {
        more = true;
        break;
      }
      const ids = await storage.retention.contactCandidates(foundCutoff, cursor, size);
      if (!ids.length) break;
      cursor = ids[ids.length - 1] as string;
      const last = await storage.retention.lastTouches(ids);
      const ready = ids.filter((id) => {
        const t = last.get(id);
        return t === undefined || t < touchCutoff;
      });
      due += ready.length;
      if (o.apply) wiped += await storage.retention.wipeContacts(ready);
      if (ids.length < size) break;
    }
    lines.push({
      target: "contacts",
      keep: `${found} days if never contacted, ${touched} days after the last touch`,
      due,
      wiped,
      more,
    });
  }

  return {
    mode: o.apply ? "applied" : "dry_run",
    at: nowIso,
    day: nowIso.slice(0, 10),
    periods_assumed: cfg.periods_assumed,
    lines,
    total_due: lines.reduce((a, l) => a + l.due, 0),
    total_wiped: lines.reduce((a, l) => a + l.wiped, 0),
  };
}

/**
 * Called on every scheduled tick; does its work once a day, from run_hour_utc. Before Archie's approval:
 * a dry run, and the decision card (opened once, refreshed while open). After: the real run. A day that
 * had only a dry run runs again for real once the approval lands.
 */
export async function retentionTick(
  storage: Storage,
  o: { dcfg: DecisionsConfig; now: Date; cfg?: RetentionConfig },
): Promise<RetentionReport | null> {
  const cfg = o.cfg ?? loadRetentionConfig();
  if (o.now.getUTCHours() < cfg.run_hour_utc) return null;
  const day = o.now.toISOString().slice(0, 10);
  const approved = Boolean(await storage.controls.get(RETENTION.approved));
  const last = (await storage.controls.get(RETENTION.last)) as {
    day: string;
    mode: RetentionReport["mode"];
  } | null;
  if (last?.day === day && (last.mode === "applied" || !approved)) return null;

  const report = await retentionPass(storage, { now: o.now, apply: approved, cfg });
  await storage.controls.set(RETENTION.last, { day, mode: report.mode }, "data_retention");
  await storage.runtimeStatus.beat("data_retention", {
    mode: report.mode,
    total_due: report.total_due,
    total_wiped: report.total_wiped,
    lines: report.lines,
  });
  if (!approved) await openRetentionDecision(storage, o.dcfg, o.now, report);
  return report;
}

/** The one card that starts real runs. Opened once; while it's open, today's dry run is in its context. */
export async function openRetentionDecision(
  storage: Storage,
  dcfg: DecisionsConfig,
  now: Date,
  report: RetentionReport,
) {
  if (await storage.decisions.openFor(RETENTION.type, RETENTION.ref)) return false;
  const hours = dcfg.deadline_hours[RETENTION.type] ?? 168;
  const parts = report.lines
    .filter((l) => l.due > 0)
    .map((l) => `${l.target} ${l.due}${l.more ? "+" : ""}`);
  await storage.decisions.open({
    type: RETENTION.type,
    source_ref: RETENTION.ref,
    summary: `Start the daily data retention run? Today's dry run would wipe personal details from ${report.total_due} rows${parts.length ? ` (${parts.join(", ")})` : ""}. Suppressions and Companies House facts are never touched. Periods are assumed (retention.json).`,
    money_at_stake_gbp: 0,
    money_kind: "none",
    options: [
      {
        key: "run",
        label: "Start real runs",
        effect:
          "From the next scheduled run, data past its period is wiped every day. It can't be undone.",
      },
      {
        key: "dont_run",
        label: "Not yet",
        effect: "Nothing is wiped; dry runs continue and the card comes back after its deadline.",
      },
    ],
    recommended: "run",
    safe_default: "dont_run",
    deadline: new Date(now.getTime() + hours * 3_600_000).toISOString(),
    context: { kind: "data_retention", dry_run: report },
    synthetic: false,
  });
  return true;
}
