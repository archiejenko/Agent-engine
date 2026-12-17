import type { SqlDriver } from "./driver.ts";

/**
 * Departments plan PR 2 (core migration 0054): the per-department event inbox and its run log.
 *
 * This file only stores and reads. The RULES (batching, one run at a time, retries, what a run may do)
 * live in packages/infra/src/departments/.
 */

export type EventSource = "smartlead" | "telegram" | "timer" | "exa" | "cron" | "dashboard";
export type EventStatus = "pending" | "claimed" | "done" | "deferred" | "failed";
export type DeptRunStatus = "running" | "sent" | "nothing_sent" | "deferred" | "failed";
export type DeptRunStepKind = "event" | "memory_load" | "model" | "tool" | "policy" | "result";

export interface DeptEventRow {
  event_id: string;
  department: string;
  source: EventSource;
  source_id: string;
  kind: string;
  payload: Record<string, unknown>;
  untrusted: boolean;
  ticket_id: string | null;
  status: EventStatus;
  run_id: string | null;
  attempts: number;
  received_at: string;
  updated_at: string;
  synthetic: boolean;
}

export interface DeptRunRow {
  run_id: string;
  department: string;
  event_ids: string[];
  status: DeptRunStatus;
  spec_hash: string;
  started_at: string;
  ended_at: string | null;
  error: string | null;
  synthetic: boolean;
}

export interface DeptRunStepRow {
  run_id: string;
  seq: number;
  kind: DeptRunStepKind;
  ref: string | null;
  body: Record<string, unknown>;
  at: string;
}

const parse = (v: unknown): Record<string, unknown> => {
  try {
    return JSON.parse(String(v ?? "{}")) as Record<string, unknown>;
  } catch {
    return {};
  }
};

const toEvent = (r: Record<string, unknown>): DeptEventRow => ({
  event_id: r.event_id as string,
  department: r.department as string,
  source: r.source as EventSource,
  source_id: r.source_id as string,
  kind: r.kind as string,
  payload: parse(r.payload),
  untrusted: Number(r.untrusted) === 1,
  ticket_id: (r.ticket_id as string | null) ?? null,
  status: r.status as EventStatus,
  run_id: (r.run_id as string | null) ?? null,
  attempts: Number(r.attempts),
  received_at: r.received_at as string,
  updated_at: r.updated_at as string,
  synthetic: Number(r.synthetic) === 1,
});

const toRun = (r: Record<string, unknown>): DeptRunRow => ({
  run_id: r.run_id as string,
  department: r.department as string,
  event_ids: JSON.parse(String(r.event_ids ?? "[]")) as string[],
  status: r.status as DeptRunStatus,
  spec_hash: r.spec_hash as string,
  started_at: r.started_at as string,
  ended_at: (r.ended_at as string | null) ?? null,
  error: (r.error as string | null) ?? null,
  synthetic: Number(r.synthetic) === 1,
});

const toStep = (r: Record<string, unknown>): DeptRunStepRow => ({
  run_id: r.run_id as string,
  seq: Number(r.seq),
  kind: r.kind as DeptRunStepKind,
  ref: (r.ref as string | null) ?? null,
  body: parse(r.body),
  at: r.at as string,
});

const one = async <T = Record<string, unknown>>(
  db: SqlDriver,
  sql: string,
  p: (string | number)[],
) => (await db.all<T>(sql, p))[0] ?? null;

/** A claim older than this cutoff whose run never finished counts as abandoned (its worker died). */
const RECLAIMABLE = "(status = 'pending' OR (status = 'claimed' AND updated_at < ?))";

export function deptEventStorage(db: SqlDriver) {
  return {
    deptEvents: {
      /** Records one event. A repeat of (source, source_id) adds nothing: returns false. */
      record: async (e: {
        event_id: string;
        department: string;
        source: EventSource;
        source_id: string;
        kind: string;
        payload?: Record<string, unknown>;
        untrusted: boolean;
        ticket_id?: string | null;
        at: string;
        synthetic?: boolean;
      }): Promise<boolean> => {
        const r = await db.run(
          `INSERT OR IGNORE INTO events (event_id, department, source, source_id, kind, payload, untrusted,
             ticket_id, status, attempts, received_at, updated_at, synthetic)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'pending', 0, ?, ?, ?)`,
          [
            e.event_id,
            e.department,
            e.source,
            e.source_id,
            e.kind,
            JSON.stringify(e.payload ?? {}),
            e.untrusted ? 1 : 0,
            e.ticket_id ?? null,
            e.at,
            e.at,
            e.synthetic ? 1 : 0,
          ],
        );
        return r.changes > 0;
      },
      get: async (event_id: string) => {
        const r = await one(db, "SELECT * FROM events WHERE event_id = ?", [event_id]);
        return r ? toEvent(r) : null;
      },
      bySource: async (source: EventSource, source_id: string) => {
        const r = await one(db, "SELECT * FROM events WHERE source = ? AND source_id = ?", [
          source,
          source_id,
        ]);
        return r ? toEvent(r) : null;
      },
      byRun: async (run_id: string) =>
        (
          await db.all("SELECT * FROM events WHERE run_id = ? ORDER BY received_at, event_id", [
            run_id,
          ])
        ).map(toEvent),
      list: async (department: string, o: { status?: EventStatus; limit?: number } = {}) =>
        (
          await db.all(
            `SELECT * FROM events WHERE department = ? ${o.status ? "AND status = ?" : ""}
             ORDER BY received_at DESC, event_id LIMIT ?`,
            [department, ...(o.status ? [o.status] : []), o.limit ?? 200],
          )
        ).map(toEvent),
      /** How many events are waiting for a run (pending, or claimed by a run that died). */
      waiting: async (department: string, leaseCutoff: string) =>
        Number(
          (
            await one<{ n: number }>(
              db,
              `SELECT COUNT(*) AS n FROM events WHERE department = ? AND ${RECLAIMABLE}`,
              [department, leaseCutoff],
            )
          )?.n ?? 0,
        ),
      /** Waiting events that already used every attempt: marked failed and returned. */
      failExhausted: async (
        department: string,
        maxAttempts: number,
        leaseCutoff: string,
        now: string,
      ) => {
        const rows = (
          await db.all(
            `SELECT * FROM events WHERE department = ? AND attempts >= ? AND ${RECLAIMABLE}`,
            [department, maxAttempts, leaseCutoff],
          )
        ).map(toEvent);
        for (const e of rows)
          await db.run(
            "UPDATE events SET status = 'failed', updated_at = ? WHERE event_id = ? AND status = ?",
            [now, e.event_id, e.status],
          );
        return rows;
      },
      /**
       * Claims up to `limit` waiting events, oldest first, for one run, in ONE statement (so two callers
       * can't take the same event), and returns what this run got.
       */
      claim: async (
        department: string,
        run_id: string,
        limit: number,
        leaseCutoff: string,
        now: string,
      ) => {
        await db.run(
          `UPDATE events SET status = 'claimed', run_id = ?, attempts = attempts + 1, updated_at = ?
           WHERE event_id IN (
             SELECT event_id FROM events WHERE department = ? AND ${RECLAIMABLE}
             ORDER BY received_at, event_id LIMIT ?)`,
          [run_id, now, department, leaseCutoff, limit],
        );
        return (
          await db.all(
            "SELECT * FROM events WHERE run_id = ? AND status = 'claimed' ORDER BY received_at, event_id",
            [run_id],
          )
        ).map(toEvent);
      },
      /**
       * Events set aside (failed on every attempt) in [since, until), with the error of the last run that
       * tried them. Read by the daily digest; set-asides send no message of their own (Archie, 2026-12-15).
       */
      setAside: async (since: string, until: string) =>
        (
          await db.all<{
            event_id: string;
            department: string;
            kind: string;
            attempts: number;
            at: string;
            error: string | null;
          }>(
            `SELECT e.event_id, e.department, e.kind, e.attempts, e.updated_at AS at, r.error
             FROM events e LEFT JOIN dept_runs r ON r.run_id = e.run_id
             WHERE e.status = 'failed' AND e.updated_at >= ? AND e.updated_at < ? AND e.synthetic = 0
             ORDER BY e.updated_at, e.event_id`,
            [since, until],
          )
        ).map((r) => ({ ...r, attempts: Number(r.attempts), error: r.error ?? null })),
      /** The run finished: its events are done (or deferred, waiting on Archie). */
      settle: async (run_id: string, status: "done" | "deferred", now: string) =>
        void (await db.run(
          "UPDATE events SET status = ?, updated_at = ? WHERE run_id = ? AND status = 'claimed'",
          [status, now, run_id],
        )),
      /** The run failed: its events go back to pending for the next run (attempts already counted). */
      release: async (run_id: string, now: string) =>
        void (await db.run(
          "UPDATE events SET status = 'pending', updated_at = ? WHERE run_id = ? AND status = 'claimed'",
          [now, run_id],
        )),
    },
    deptRuns: {
      start: async (r: {
        run_id: string;
        department: string;
        event_ids: string[];
        spec_hash: string;
        at: string;
        synthetic?: boolean;
      }) =>
        void (await db.run(
          `INSERT INTO dept_runs (run_id, department, event_ids, status, spec_hash, started_at, synthetic)
           VALUES (?, ?, ?, 'running', ?, ?, ?)`,
          [
            r.run_id,
            r.department,
            JSON.stringify(r.event_ids),
            r.spec_hash,
            r.at,
            r.synthetic ? 1 : 0,
          ],
        )),
      /** Ends a running run. False if it wasn't running (already ended, or never started). */
      finish: async (
        run_id: string,
        status: Exclude<DeptRunStatus, "running">,
        at: string,
        error?: string | null,
      ) =>
        (
          await db.run(
            "UPDATE dept_runs SET status = ?, ended_at = ?, error = ? WHERE run_id = ? AND status = 'running'",
            [status, at, error ?? null, run_id],
          )
        ).changes > 0,
      /** Runs still 'running' that started before the cutoff: their worker died. Marked failed. */
      failStale: async (department: string, cutoff: string, now: string) =>
        (
          await db.run(
            `UPDATE dept_runs SET status = 'failed', ended_at = ?, error = 'abandoned: the worker stopped mid-run'
             WHERE department = ? AND status = 'running' AND started_at < ?`,
            [now, department, cutoff],
          )
        ).changes,
      get: async (run_id: string) => {
        const r = await one(db, "SELECT * FROM dept_runs WHERE run_id = ?", [run_id]);
        return r ? toRun(r) : null;
      },
      list: async (department: string, limit = 50) =>
        (
          await db.all(
            "SELECT * FROM dept_runs WHERE department = ? ORDER BY started_at DESC LIMIT ?",
            [department, limit],
          )
        ).map(toRun),
      running: async (department: string) =>
        (
          await db.all("SELECT * FROM dept_runs WHERE department = ? AND status = 'running'", [
            department,
          ])
        ).map(toRun),
      /** Appends one step to a run's log (append-only). */
      step: async (s: {
        run_id: string;
        kind: DeptRunStepKind;
        ref?: string | null;
        body?: Record<string, unknown>;
        at: string;
      }) =>
        void (await db.run(
          `INSERT INTO dept_run_steps (run_id, seq, kind, ref, body, at)
           VALUES (?, (SELECT COALESCE(MAX(seq), 0) + 1 FROM dept_run_steps WHERE run_id = ?), ?, ?, ?, ?)`,
          [s.run_id, s.run_id, s.kind, s.ref ?? null, JSON.stringify(s.body ?? {}), s.at],
        )),
      steps: async (run_id: string) =>
        (await db.all("SELECT * FROM dept_run_steps WHERE run_id = ? ORDER BY seq", [run_id])).map(
          toStep,
        ),
    },
  };
}

export interface TimerRow {
  timer_id: string;
  department: string;
  kind: "followup" | "schedule";
  ticket_id: string | null;
  task_id: string | null;
  reason: string;
  due_at: string;
  recurrence: Record<string, unknown> | null;
  status: "pending" | "done" | "cancelled";
  created_by: string;
  created_at: string;
  updated_at: string;
  synthetic: boolean;
}

const toTimer = (r: Record<string, unknown>): TimerRow => ({
  timer_id: r.timer_id as string,
  department: r.department as string,
  kind: r.kind as TimerRow["kind"],
  ticket_id: (r.ticket_id as string | null) ?? null,
  task_id: (r.task_id as string | null) ?? null,
  reason: r.reason as string,
  due_at: r.due_at as string,
  recurrence: r.recurrence == null ? null : parse(r.recurrence),
  status: r.status as TimerRow["status"],
  created_by: r.created_by as string,
  created_at: r.created_at as string,
  updated_at: r.updated_at as string,
  synthetic: Number(r.synthetic) === 1,
});

/** Departments plan PR 3 (core 0055): follow-ups and schedules. Rules live in infra/departments/timers.ts. */
export function timerStorage(db: SqlDriver) {
  return {
    timers: {
      /** Adds a timer; an existing timer_id adds nothing (returns false). */
      add: async (
        t: Omit<TimerRow, "status" | "updated_at" | "synthetic"> & { synthetic?: boolean },
      ) =>
        (
          await db.run(
            `INSERT OR IGNORE INTO timers (timer_id, department, kind, ticket_id, task_id, reason, due_at,
               recurrence, status, created_by, created_at, updated_at, synthetic)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'pending', ?, ?, ?, ?)`,
            [
              t.timer_id,
              t.department,
              t.kind,
              t.ticket_id,
              t.task_id,
              t.reason,
              t.due_at,
              t.recurrence ? JSON.stringify(t.recurrence) : null,
              t.created_by,
              t.created_at,
              t.created_at,
              t.synthetic ? 1 : 0,
            ],
          )
        ).changes > 0,
      get: async (timer_id: string) => {
        const r = await one(db, "SELECT * FROM timers WHERE timer_id = ?", [timer_id]);
        return r ? toTimer(r) : null;
      },
      due: async (now: string, limit = 200) =>
        (
          await db.all(
            "SELECT * FROM timers WHERE status = 'pending' AND due_at <= ? ORDER BY due_at, timer_id LIMIT ?",
            [now, limit],
          )
        ).map(toTimer),
      list: async (
        o: { department?: string; kind?: TimerRow["kind"]; status?: TimerRow["status"] } = {},
      ) => {
        const filters = [
          ["department", o.department],
          ["kind", o.kind],
          ["status", o.status],
        ].filter((f): f is [string, string] => Boolean(f[1]));
        const where = filters.map(([col]) => `${col} = ?`);
        const p = filters.map(([, v]) => v);
        return (
          await db.all(
            `SELECT * FROM timers ${where.length ? `WHERE ${where.join(" AND ")}` : ""} ORDER BY due_at, timer_id`,
            p,
          )
        ).map(toTimer);
      },
      openForTask: async (task_id: string) =>
        Number(
          (
            await one<{ n: number }>(
              db,
              "SELECT COUNT(*) AS n FROM timers WHERE task_id = ? AND kind = 'followup' AND status = 'pending'",
              [task_id],
            )
          )?.n ?? 0,
        ),
      /** Moves a pending timer on, only if it is still due at `fromDue` (so a repeat tick does nothing). */
      advance: async (timer_id: string, fromDue: string, toDue: string, now: string) =>
        (
          await db.run(
            "UPDATE timers SET due_at = ?, updated_at = ? WHERE timer_id = ? AND status = 'pending' AND due_at = ?",
            [toDue, now, timer_id, fromDue],
          )
        ).changes > 0,
      /** Closes a pending timer as done or cancelled, only if still due at `fromDue` when given. */
      close: async (
        timer_id: string,
        status: "done" | "cancelled",
        now: string,
        fromDue?: string,
      ) =>
        (
          await db.run(
            `UPDATE timers SET status = ?, updated_at = ? WHERE timer_id = ? AND status = 'pending'
             ${fromDue ? "AND due_at = ?" : ""}`,
            [status, now, timer_id, ...(fromDue ? [fromDue] : [])],
          )
        ).changes > 0,
      /** A schedule's recurrence changed in its spec: store it and its new due time. */
      reschedule: async (
        timer_id: string,
        recurrence: Record<string, unknown>,
        due_at: string,
        reason: string,
        now: string,
      ) =>
        void (await db.run(
          "UPDATE timers SET recurrence = ?, due_at = ?, reason = ?, status = 'pending', updated_at = ? WHERE timer_id = ?",
          [JSON.stringify(recurrence), due_at, reason, now, timer_id],
        )),
    },
  };
}

export type TimerStorage = ReturnType<typeof timerStorage>;

export type DeptEventStorage = ReturnType<typeof deptEventStorage>;
