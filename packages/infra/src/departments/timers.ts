import { zonedParts, zonedTimeToUtc } from "@ae/config";
import type { Department, Recurrence } from "@ae/config/departments";
import type { Storage, TimerRow } from "@ae/storage";
import { recordEvent } from "./inbox.ts";

/**
 * Departments plan PR 3: timers. Follow-ups (one-off, set by an agent through `set_followup`) and
 * schedules (recurring, from a department's spec). On each cron tick (every 5 minutes, decision H), each
 * due timer writes ONE `timer_due` event to its department's inbox; a follow-up is then marked done and a
 * schedule moves to its next time. Timers never start runs themselves.
 *
 * Exactly once: the event's source id is `<timer_id>:<due_at>`, so writing it twice adds nothing, and the
 * timer only moves if it is still due at that time. A tick that dies between the two writes is finished by
 * the next tick.
 */

export const TIMER_EVENT = "timer_due";

/** The next time a recurrence fires strictly after `after`. Daily times are London wall-clock times. Pure. */
export function nextOccurrence(rec: Recurrence, after: Date): Date {
  if ("every_minutes" in rec) return new Date(after.getTime() + rec.every_minutes * 60_000);
  const [hh, mm] = rec.at.split(":").map(Number) as [number, number];
  const p = zonedParts(after, rec.tz);
  for (let add = 0; add <= 2; add++) {
    const at = zonedTimeToUtc(rec.tz, p.year, p.month, p.day + add, hh, mm);
    if (at.getTime() > after.getTime()) return at;
  }
  throw new Error("no next occurrence within two days");
}

export interface TimersTickResult {
  fired: number;
  followups_done: number;
  schedules_advanced: number;
  departments: string[];
}

/** One tick: fires every due timer. Returns which departments got events (to wake their inboxes). */
export async function timersTick(d: {
  storage: Storage;
  now: () => Date;
}): Promise<TimersTickResult> {
  const now = d.now();
  const nowIso = now.toISOString();
  const out: TimersTickResult = {
    fired: 0,
    followups_done: 0,
    schedules_advanced: 0,
    departments: [],
  };
  const woken = new Set<string>();
  for (const t of await d.storage.timers.due(nowIso)) {
    const { inserted } = await recordEvent(d.storage, {
      department: t.department,
      source: "timer",
      source_id: `${t.timer_id}:${t.due_at}`,
      kind: TIMER_EVENT,
      payload: {
        timer_id: t.timer_id,
        timer_kind: t.kind,
        reason: t.reason,
        due_at: t.due_at,
        task_id: t.task_id,
        ticket_id: t.ticket_id,
      },
      untrusted: false,
      ticket_id: t.ticket_id,
      now,
      synthetic: t.synthetic,
    });
    if (inserted) out.fired++;
    woken.add(t.department);
    if (t.kind === "followup") {
      if (await d.storage.timers.close(t.timer_id, "done", nowIso, t.due_at)) out.followups_done++;
    } else {
      // Skip missed occurrences (a long outage fires once, not once per missed slot).
      const next = nextOccurrence(t.recurrence as Recurrence, now).toISOString();
      if (await d.storage.timers.advance(t.timer_id, t.due_at, next, nowIso))
        out.schedules_advanced++;
    }
  }
  out.departments = [...woken].sort();
  return out;
}

const scheduleId = (department: string, id: string) => `sched:${department}:${id}`;

/**
 * Makes the stored schedules match the specs: adds new ones, updates a changed recurrence or reason, and
 * cancels schedules a spec no longer lists. Idempotent; run on every tick.
 */
export async function syncSchedules(d: {
  storage: Storage;
  departments: Map<string, Department>;
  now: () => Date;
}): Promise<{ added: number; updated: number; cancelled: number }> {
  const now = d.now();
  const nowIso = now.toISOString();
  const r = { added: 0, updated: 0, cancelled: 0 };
  const stored = await d.storage.timers.list({ kind: "schedule" });
  const wanted = new Set<string>();
  for (const dept of d.departments.values())
    for (const s of dept.spec.schedules) {
      const id = scheduleId(dept.spec.department, s.id);
      wanted.add(id);
      const have = stored.find((t) => t.timer_id === id);
      const due = nextOccurrence(s.recurrence, now).toISOString();
      if (!have) {
        await d.storage.timers.add({
          timer_id: id,
          department: dept.spec.department,
          kind: "schedule",
          ticket_id: null,
          task_id: null,
          reason: s.reason,
          due_at: due,
          recurrence: s.recurrence,
          created_by: "spec",
          created_at: nowIso,
        });
        r.added++;
      } else if (
        have.status !== "pending" ||
        have.reason !== s.reason ||
        JSON.stringify(have.recurrence) !== JSON.stringify(s.recurrence)
      ) {
        await d.storage.timers.reschedule(id, s.recurrence, due, s.reason, nowIso);
        r.updated++;
      }
    }
  for (const t of stored)
    if (t.status === "pending" && !wanted.has(t.timer_id)) {
      await d.storage.timers.close(t.timer_id, "cancelled", nowIso);
      r.cancelled++;
    }
  return r;
}

export class FollowupRefusedError extends Error {
  constructor(why: string) {
    super(`set_followup refused: ${why}`);
    this.name = "FollowupRefusedError";
  }
}

/**
 * Sets a one-off follow-up for a task. Checked in code: the due time is in the future and within the
 * department's `max_days_ahead`, the reason is short, and the task has fewer than `max_open_per_task`
 * open follow-ups. Returns the new timer.
 */
export async function setFollowup(
  d: { storage: Storage; now: () => Date },
  a: {
    department: Department;
    task_id: string;
    ticket_id: string | null;
    due_at: string;
    reason: string;
    created_by: string;
    synthetic?: boolean;
  },
): Promise<TimerRow> {
  const now = d.now();
  const due = new Date(a.due_at);
  if (Number.isNaN(due.getTime())) throw new FollowupRefusedError("due_at isn't a date");
  if (due.getTime() <= now.getTime()) throw new FollowupRefusedError("due_at is in the past");
  const max = a.department.spec.followup;
  if (due.getTime() > now.getTime() + max.max_days_ahead * 86_400_000)
    throw new FollowupRefusedError(`due_at is more than ${max.max_days_ahead} days ahead`);
  const reason = a.reason.trim();
  if (reason.length < 1 || reason.length > 300)
    throw new FollowupRefusedError("the reason must be 1-300 characters");
  if ((await d.storage.timers.openForTask(a.task_id)) >= max.max_open_per_task)
    throw new FollowupRefusedError(`the task already has ${max.max_open_per_task} open follow-ups`);
  const timer_id = `fu_${crypto.randomUUID()}`;
  await d.storage.timers.add({
    timer_id,
    department: a.department.spec.department,
    kind: "followup",
    ticket_id: a.ticket_id,
    task_id: a.task_id,
    reason,
    due_at: due.toISOString(),
    recurrence: null,
    created_by: a.created_by,
    created_at: now.toISOString(),
    synthetic: a.synthetic ?? false,
  });
  const t = await d.storage.timers.get(timer_id);
  if (!t) throw new Error("follow-up not stored");
  return t;
}
