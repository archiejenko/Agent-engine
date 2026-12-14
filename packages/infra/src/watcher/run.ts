import { loadWatcherConfig, type WatcherConfig } from "@ae/config";
import { AgentLimitError, type FixAction, fixerStorage, fixForCheck } from "@ae/guardrails";
import type { Storage, TicketRow } from "@ae/storage";
import { raiseIncident } from "../incidents.ts";
import { openFindingTicket, transitionTicket } from "../tickets.ts";
import { runChecks, type WatchFinding } from "./checks.ts";

/**
 * Core build Phase 5: one watcher tick (every 15 minutes, gated on the existing 5-minute cron).
 *
 * In plain English, for each finding from the model-free checks:
 * 1. Open ONE incident ticket (or add the new evidence to the open one).
 * 2. A NEW incident may get one plain-English explanation from a model (the only model call here),
 *    under the watcher's £1/day cap and the global cap. Refused or failing: the deterministic summary
 *    stands. A quiet tick makes no model call at all.
 * 3. If the finding has a fix on the closed list (packages/guardrails/src/fixes.ts), the fixer opens a
 *    child fix ticket and runs that ONE fix, recording the state before and after. At most 2 attempts
 *    per incident, counted on the incident ticket; a third is refused and escalated.
 * 4. Anything without a fix, a fix that fails, or a fix refused by the agent deny-list, escalates to
 *    Archie (a "watcher" alert, which Telegram sends at once) with no action.
 *
 * The watcher and fixer act as "watcher" and "fixer": every action function on the deny-list refuses
 * them (packages/guardrails/src/agent-limits.ts), so even a mistake here can't send, launch, raise,
 * approve, decide or touch a guardrail.
 */
export const WATCHER = "watcher";
export const FIXER = "fixer";
const LAST_TICK = "watcher:last_tick";

/** Explains one new incident in plain English, or null (no client, over a cap, or the call failed). */
export type IncidentExplainer = (
  ticket: TicketRow,
  finding: WatchFinding,
) => Promise<string | null>;

export interface WatcherDeps {
  storage: Storage;
  now: () => Date;
  includeSynthetic: boolean;
  synthetic: boolean;
  cfg?: WatcherConfig;
  /** Absent: no explanations (the deterministic summary only). */
  explain?: IncidentExplainer | null;
  /** Tests only: a different fix list (to prove a fix that tries a denied action is refused). */
  fixFor?: (check: string) => FixAction | null;
}

export interface WatcherTickResult {
  skipped?: string;
  findings: number;
  opened: string[];
  fixes: { incident: string; fix_ticket: string; action: string; ok: boolean }[];
  escalated: { incident: string; why: string }[];
  explained: number;
  /** Urgent alerts raised this tick for a wide fix: the job sends them to Telegram straight away. */
  urgent_alerts: number;
}

/** Whether 15 minutes have passed since the last tick (the cron runs every 5). */
export async function watcherDue(storage: Storage, now: Date, cfg = loadWatcherConfig()) {
  const last = await storage.controls.get<string>(LAST_TICK);
  return !last || now.getTime() - Date.parse(last) >= cfg.every_minutes * 60_000 - 1000;
}

async function escalate(
  d: WatcherDeps,
  incident: TicketRow,
  finding: WatchFinding,
  why: string,
  out: WatcherTickResult,
) {
  const at = d.now().toISOString();
  await d.storage.tickets.addEvent({
    event_id: `${incident.ticket_id}:escalated:${at}`,
    ticket_id: incident.ticket_id,
    at,
    actor: FIXER,
    kind: "comment",
    body: { escalated: why, action: "none" },
    synthetic: incident.synthetic,
  });
  if (finding.alert !== false)
    await d.storage.alerts.raise("watcher", `Needs you: ${finding.title}. ${why}`, {
      ticket_id: incident.ticket_id,
      check: finding.check,
      escalated: true,
    });
  out.escalated.push({ incident: incident.ticket_id, why });
}

async function attemptFix(
  d: WatcherDeps,
  incident: TicketRow,
  finding: WatchFinding,
  fix: FixAction,
  cfg: WatcherConfig,
  out: WatcherTickResult,
) {
  const attempt = incident.fix_attempts + 1;
  if (attempt > cfg.fixes.max_attempts) {
    // Refused: the limit is counted on the incident ticket. Escalated once.
    const events = await d.storage.tickets.events(incident.ticket_id);
    if (!events.some((e) => (e.body as { fix_refused?: unknown }).fix_refused)) {
      const at = d.now().toISOString();
      await d.storage.tickets.addEvent({
        event_id: `${incident.ticket_id}:fix_refused`,
        ticket_id: incident.ticket_id,
        at,
        actor: FIXER,
        kind: "comment",
        body: { fix_refused: `attempt ${attempt} of ${cfg.fixes.max_attempts}`, action: fix.id },
        synthetic: incident.synthetic,
      });
      await escalate(
        d,
        incident,
        finding,
        `The fixer has already tried ${cfg.fixes.max_attempts} times ("${fix.describe}") and won't try again.`,
        out,
      );
    }
    return;
  }
  const at = d.now().toISOString();
  // Counted BEFORE the fix runs, so a crash mid-fix still uses up the attempt.
  await d.storage.tickets.updateFields(incident.ticket_id, { fix_attempts: attempt }, at);
  const { ticket: fixTicket } = await openFindingTicket(
    { storage: d.storage, now: d.now },
    {
      type: "fix",
      title: `Fix ${attempt}: ${fix.describe}`.slice(0, 200),
      summary: `For incident "${incident.title}".`,
      created_by: FIXER,
      finding_key: null,
      subject_ref: `fix:${finding.key}:${incident.ticket_id}:${attempt}`,
      parent_ticket_id: incident.ticket_id,
      market: incident.market,
      synthetic: incident.synthetic,
    },
  );
  try {
    const r = await fix.run(fixerStorage(d.storage), finding.target ?? {});
    await d.storage.tickets.addEvent({
      event_id: `${fixTicket.ticket_id}:fix_action`,
      ticket_id: fixTicket.ticket_id,
      at,
      actor: FIXER,
      kind: "fix_action",
      body: { action: r.action, before: r.before, after: r.after, attempt },
      synthetic: incident.synthetic,
    });
    await transitionTicket({ storage: d.storage, now: d.now }, fixTicket.ticket_id, "done", {
      actor: FIXER,
      reason: `${r.action} applied`,
    });
    if (fix.wide) {
      // Archie (2026-12-13): pausing the whole queue or a whole domain is told to him at once, as an
      // urgent alert, every time; the record-only week doesn't hold it back.
      await d.storage.alerts.raise(
        "watcher",
        `URGENT, fixer acted: ${fix.describe} Reason: ${finding.title}. Nothing more is sent or started there until you resume it from the dashboard.`,
        {
          ticket_id: incident.ticket_id,
          fix_ticket_id: fixTicket.ticket_id,
          action: r.action,
          wide: true,
        },
      );
      out.urgent_alerts++;
    } else if (finding.alert !== false)
      await d.storage.alerts.raise(
        "watcher",
        `Fixed: ${finding.title}. ${fix.describe} (attempt ${attempt} of ${cfg.fixes.max_attempts}). Undo it from the dashboard when you're ready.`,
        { ticket_id: incident.ticket_id, fix_ticket_id: fixTicket.ticket_id, action: r.action },
      );
    out.fixes.push({
      incident: incident.ticket_id,
      fix_ticket: fixTicket.ticket_id,
      action: r.action,
      ok: true,
    });
  } catch (e) {
    const refused = e instanceof AgentLimitError;
    await d.storage.tickets.addEvent({
      event_id: `${fixTicket.ticket_id}:fix_failed`,
      ticket_id: fixTicket.ticket_id,
      at,
      actor: FIXER,
      kind: "comment",
      body: { fix_failed: (e as Error).message.slice(0, 300), refused_by_deny_list: refused },
      synthetic: incident.synthetic,
    });
    await transitionTicket({ storage: d.storage, now: d.now }, fixTicket.ticket_id, "failed", {
      actor: FIXER,
      reason: refused ? "refused by the agent deny-list" : "the fix failed",
    });
    out.fixes.push({
      incident: incident.ticket_id,
      fix_ticket: fixTicket.ticket_id,
      action: fix.id,
      ok: false,
    });
    await escalate(
      d,
      incident,
      finding,
      refused
        ? `The fix was refused: ${(e as Error).message}. Nothing was changed.`
        : `The fix failed (${(e as Error).message.slice(0, 200)}). Nothing more will be tried automatically.`,
      out,
    );
  }
}

export async function watcherTick(d: WatcherDeps): Promise<WatcherTickResult> {
  const cfg = d.cfg ?? loadWatcherConfig();
  const now = d.now();
  const out: WatcherTickResult = {
    findings: 0,
    opened: [],
    fixes: [],
    escalated: [],
    explained: 0,
    urgent_alerts: 0,
  };
  if (!(await watcherDue(d.storage, now, cfg))) return { ...out, skipped: "not due" };
  await d.storage.controls.set(LAST_TICK, now.toISOString(), WATCHER);
  const findings = await runChecks(d.storage, {
    now,
    cfg,
    includeSynthetic: d.includeSynthetic,
    synthetic: d.synthetic,
  });
  out.findings = findings.length;
  const fixFor = d.fixFor ?? fixForCheck;
  for (const f of findings) {
    if (f.dedupe === "once" && (await d.storage.tickets.bySubject(`finding:${f.key}`, "incident")))
      continue;
    const { ticket, created } = await raiseIncident({ storage: d.storage, now: d.now }, f, WATCHER);
    if (created) {
      out.opened.push(ticket.ticket_id);
      if (d.explain) {
        // A failing explanation never blocks the incident, but it is recorded (never silently lost).
        const text = await d.explain(ticket, f).catch(async (e: unknown) => {
          await d.storage.tickets.addEvent({
            event_id: `${ticket.ticket_id}:explain_failed`,
            ticket_id: ticket.ticket_id,
            at: now.toISOString(),
            actor: WATCHER,
            kind: "comment",
            body: { explain_failed: String((e as Error)?.message ?? e).slice(0, 300) },
            synthetic: ticket.synthetic,
          });
          return null;
        });
        if (text) {
          out.explained++;
          await d.storage.tickets.addEvent({
            event_id: `${ticket.ticket_id}:explained`,
            ticket_id: ticket.ticket_id,
            at: now.toISOString(),
            actor: WATCHER,
            kind: "agent_message",
            body: { explanation: text },
            synthetic: ticket.synthetic,
          });
        }
      }
    }
    const fix = fixFor(f.check);
    if (!fix) {
      if (created)
        await escalate(
          d,
          ticket,
          f,
          "There is no automatic fix for this; nothing was changed.",
          out,
        );
      continue;
    }
    if (!created && (await fix.holds(fixerStorage(d.storage), f.target ?? {}))) continue;
    await attemptFix(d, ticket, f, fix, cfg, out);
  }
  return out;
}
