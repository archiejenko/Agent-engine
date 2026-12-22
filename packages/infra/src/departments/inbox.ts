import type { Department } from "@ae/config/departments";
import type {
  DeptEventRow,
  DeptRunStatus,
  DeptRunStepKind,
  EventSource,
  Storage,
} from "@ae/storage";
import { emptyLoad, loadContext, loadReport, type MemoryLoad } from "../memory.ts";

/**
 * Departments plan PR 2: the per-department inbox. Runtime-neutral: the Cloudflare Durable Object
 * (`DepartmentInbox`, one per department) and the local Node runner both call `runInboxOnce`.
 *
 * - Every trigger writes an EVENT (`recordEvent`); nothing calls an agent directly. A repeated delivery
 *   (same source + source id) adds nothing.
 * - A run claims up to `inbox.max_batch` waiting events, oldest first, in one statement, so several quick
 *   events become one run and no event is taken twice.
 * - One run at a time per department (mid-run policy `queue`, decision I): while a run is going, new
 *   events wait for the next run.
 * - Every run ends in exactly one of sent | nothing_sent | deferred. A run that throws ends `failed`; its
 *   events go back to pending and are retried by the next run, up to `inbox.max_attempts`, then they are
 *   set aside (status failed) and listed in the next daily digest. A run whose worker died is noticed by its lease and treated the same way.
 * - A retried run may run a handler twice. External actions are safe from that through the recorded
 *   effects (rule 17); handlers must be idempotent for everything else.
 */

export type RunOutcome = Exclude<DeptRunStatus, "running" | "failed">;

export interface DeptRunContext {
  storage: Storage;
  department: Department;
  run_id: string;
  now: () => Date;
  synthetic: boolean;
  /** True when any event of the run carries outside content: memory is read-only for this run. */
  untrusted: boolean;
  /**
   * Departments step 3: the memory this run loaded (facts, company sources, the task's progress, the
   * lessons whose topics match its events), within the spec's token budget. Logged as a `memory_load` step.
   */
  memory: MemoryLoad;
  /** Appends one step to the run's log. */
  step(kind: DeptRunStepKind, ref?: string | null, body?: Record<string, unknown>): Promise<void>;
}

/** Handles every event of one kind in a run. Must be idempotent (a failed run is retried). */
export type DeptHandler = (
  ctx: DeptRunContext,
  events: DeptEventRow[],
) => Promise<{ outcome: RunOutcome; note?: string }>;

/** Handlers by department, then by event kind. */
export type DeptHandlers = Record<string, Record<string, DeptHandler>>;

export interface InboxDeps {
  storage: Storage;
  departments: Map<string, Department>;
  handlers: DeptHandlers;
  now: () => Date;
  synthetic?: boolean;
  /** A claimed event or a running run older than this is treated as abandoned. Default 15 minutes. */
  leaseMinutes?: number;
}

export type InboxResult =
  | { ran: true; run_id: string; status: DeptRunStatus; events: number }
  | { ran: false; reason: "busy" | "idle" };

/** Which outcome a whole run has: deferred beats sent beats nothing_sent. Pure. */
export function combineOutcomes(outcomes: RunOutcome[]): RunOutcome {
  if (outcomes.includes("deferred")) return "deferred";
  if (outcomes.includes("sent")) return "sent";
  return "nothing_sent";
}

/**
 * When the inbox's next alarm should fire after a wake: an alarm already set stays (so five quick
 * events still make one run), otherwise after the batch window. Pure.
 */
export function wakeAt(currentAlarm: number | null, nowMs: number, batchWindowS: number): number {
  return currentAlarm ?? nowMs + batchWindowS * 1000;
}

/** Records one event for a department. Returns whether it was new (a repeat adds nothing). */
export async function recordEvent(
  storage: Storage,
  e: {
    department: string;
    source: EventSource;
    source_id: string;
    kind: string;
    payload?: Record<string, unknown>;
    untrusted: boolean;
    ticket_id?: string | null;
    now: Date;
    synthetic?: boolean;
  },
): Promise<{ inserted: boolean }> {
  const inserted = await storage.deptEvents.record({
    event_id: `ev_${crypto.randomUUID()}`,
    department: e.department,
    source: e.source,
    source_id: e.source_id,
    kind: e.kind,
    ...(e.payload ? { payload: e.payload } : {}),
    untrusted: e.untrusted,
    ticket_id: e.ticket_id ?? null,
    at: e.now.toISOString(),
    synthetic: e.synthetic ?? false,
  });
  return { inserted };
}

/** One line, no addresses, bounded: what a failed run stores as its error. */
export function runErrorText(e: unknown): string {
  const msg = e instanceof Error ? `${e.name}: ${e.message}` : String(e);
  return msg
    .replace(/[^\s@<>"']+@[^\s@<>"']+/g, "[address]")
    .replace(/\s+/g, " ")
    .slice(0, 300);
}

/** Runs one batch for one department, if nothing else is running for it. */
export async function runInboxOnce(d: InboxDeps, department: string): Promise<InboxResult> {
  const dept = d.departments.get(department);
  if (!dept) throw new Error(`no department called ${department}`);
  const { storage } = d;
  const now = d.now();
  const nowIso = now.toISOString();
  const cutoff = new Date(now.getTime() - (d.leaseMinutes ?? 15) * 60_000).toISOString();

  // A run that died is failed (its claimed events become reclaimable by the lease); a live one blocks.
  await storage.deptRuns.failStale(department, cutoff, nowIso);
  if ((await storage.deptRuns.running(department)).length > 0)
    return { ran: false, reason: "busy" };

  // Events that used every attempt are set aside (status failed). No message of its own: the daily
  // digest lists them (Archie, 2026-12-15: start quiet).
  await storage.deptEvents.failExhausted(department, dept.spec.inbox.max_attempts, cutoff, nowIso);

  const run_id = `dr_${crypto.randomUUID()}`;
  const events = await storage.deptEvents.claim(
    department,
    run_id,
    dept.spec.inbox.max_batch,
    cutoff,
    nowIso,
  );
  if (events.length === 0) return { ran: false, reason: "idle" };

  const synthetic = d.synthetic ?? events.every((e) => e.synthetic);
  await storage.deptRuns.start({
    run_id,
    department,
    event_ids: events.map((e) => e.event_id),
    spec_hash: dept.spec_hash,
    at: nowIso,
    synthetic,
  });
  // Departments step 3: the topics of this run (each event's kind plus any topics it names) and the
  // first task it names decide which memory loads.
  const topics = [
    ...new Set(
      events.flatMap((e) => [
        e.kind,
        ...(Array.isArray(e.payload.topics)
          ? (e.payload.topics as unknown[]).filter((t): t is string => typeof t === "string")
          : []),
      ]),
    ),
  ];
  const task_id =
    events.map((e) => e.payload.task_id).find((t): t is string => typeof t === "string") ?? null;
  const ctx: DeptRunContext = {
    storage,
    memory: emptyLoad(dept, topics, task_id),
    department: dept,
    run_id,
    now: d.now,
    synthetic,
    untrusted: events.some((e) => e.untrusted),
    step: (kind, ref, body) =>
      storage.deptRuns.step({
        run_id,
        kind,
        ref: ref ?? null,
        ...(body ? { body } : {}),
        at: d.now().toISOString(),
      }),
  };
  for (const e of events)
    await ctx.step("event", e.event_id, { kind: e.kind, source: e.source, attempt: e.attempts });

  try {
    // A memory read that fails fails the run (retried later): a run never goes ahead without its lessons.
    ctx.memory = await loadContext(storage, dept, { topics, task_id });
    await ctx.step("memory_load", null, loadReport(ctx.memory));
    const byKind = new Map<string, DeptEventRow[]>();
    for (const e of events) byKind.set(e.kind, [...(byKind.get(e.kind) ?? []), e]);
    const outcomes: RunOutcome[] = [];
    for (const [kind, list] of byKind) {
      const handler = d.handlers[department]?.[kind];
      const r = handler
        ? await handler(ctx, list)
        : { outcome: "nothing_sent" as const, note: `no handler for ${kind}` };
      await ctx.step("result", kind, {
        outcome: r.outcome,
        events: list.length,
        note: r.note ?? null,
      });
      outcomes.push(r.outcome);
    }
    const status = combineOutcomes(outcomes);
    const end = d.now().toISOString();
    await storage.deptEvents.settle(run_id, status === "deferred" ? "deferred" : "done", end);
    await storage.deptRuns.finish(run_id, status, end);
    return { ran: true, run_id, status, events: events.length };
  } catch (e) {
    const end = d.now().toISOString();
    const error = runErrorText(e);
    await ctx.step("result", null, { outcome: "failed", error });
    await storage.deptEvents.release(run_id, end);
    await storage.deptRuns.finish(run_id, "failed", end, error);
    return { ran: true, run_id, status: "failed", events: events.length };
  }
}
