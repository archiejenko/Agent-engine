import { loadInfraConfig } from "@ae/config";
import { type Department, loadDepartments } from "@ae/config/departments";
import type { Storage, StoredTask } from "@ae/storage";
import { openSqliteStorage } from "@ae/storage/sqlite";
import { beforeEach, describe, expect, it } from "vitest";
import { runInboxOnce } from "../departments/inbox.ts";
import {
  FollowupRefusedError,
  nextOccurrence,
  setFollowup,
  syncSchedules,
  TIMER_EVENT,
  timersTick,
} from "../departments/timers.ts";
import { registerDepartmentTools } from "../departments/tools.ts";
import { ToolRegistry } from "../tools.ts";

/** Departments plan PR 3 (gate 1): timers and set_followup. */

let storage: Storage;
let clock: Date;
const depts = await loadDepartments();
const outbound = depts.get("outbound") as Department;
const now = () => clock;
const later = (minutes: number) => {
  clock = new Date(clock.getTime() + minutes * 60_000);
};
const follow = (task_id: string, inMinutes: number, reason = "no answer to our reply") =>
  setFollowup(
    { storage, now },
    {
      department: outbound,
      task_id,
      ticket_id: null,
      due_at: new Date(clock.getTime() + inMinutes * 60_000).toISOString(),
      reason,
      created_by: "test",
    },
  );
/** A copy of the outbound department with one extra schedule. */
const withSchedule = (
  rec: Department["spec"]["schedules"][number]["recurrence"],
  reason = "daily",
) =>
  new Map([
    [
      "outbound",
      {
        ...outbound,
        spec: { ...outbound.spec, schedules: [{ id: "digest", reason, recurrence: rec }] },
      },
    ],
  ]);

beforeEach(async () => {
  storage = await openSqliteStorage(":memory:");
  clock = new Date("2026-12-15T10:00:00Z");
});

describe("follow-ups", () => {
  it("a due follow-up writes exactly one event across two ticks, then is done", async () => {
    const t = await follow("task-1", 30);
    expect((await timersTick({ storage, now })).fired).toBe(0);
    later(31);
    const first = await timersTick({ storage, now });
    expect(first).toMatchObject({ fired: 1, followups_done: 1, departments: ["outbound"] });
    expect((await timersTick({ storage, now })).fired).toBe(0);
    const events = await storage.deptEvents.list("outbound");
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({ source: "timer", kind: TIMER_EVENT, untrusted: false });
    expect(events[0]?.payload).toMatchObject({ timer_id: t.timer_id, task_id: "task-1" });
    expect((await storage.timers.get(t.timer_id))?.status).toBe("done");
  });

  it("a tick that died after writing the event is finished by the next tick, without a second event", async () => {
    const t = await follow("task-2", 5);
    later(6);
    // Simulate the first half of a tick: the event is written, then the worker dies.
    await storage.deptEvents.record({
      event_id: "ev_x",
      department: "outbound",
      source: "timer",
      source_id: `${t.timer_id}:${t.due_at}`,
      kind: TIMER_EVENT,
      untrusted: false,
      at: clock.toISOString(),
    });
    const r = await timersTick({ storage, now });
    expect(r).toMatchObject({ fired: 0, followups_done: 1 });
    expect(await storage.deptEvents.list("outbound")).toHaveLength(1);
  });

  it("refuses a past date, a date too far ahead, an empty reason and too many open follow-ups", async () => {
    await expect(follow("t", -1)).rejects.toBeInstanceOf(FollowupRefusedError);
    const max = outbound.spec.followup;
    await expect(follow("t", (max.max_days_ahead + 1) * 1440)).rejects.toThrow(/days ahead/);
    await expect(follow("t", 10, "   ")).rejects.toThrow(/reason/);
    for (let i = 0; i < max.max_open_per_task; i++) await follow("busy", 10 + i);
    await expect(follow("busy", 60)).rejects.toThrow(/open follow-ups/);
  });

  it("set_followup goes through the tool registry and finds the department from the task's playbook", async () => {
    const reg = new ToolRegistry(storage, loadInfraConfig());
    registerDepartmentTools(reg, { storage, now, departments: async () => depts });
    const task = {
      task_id: "task-9",
      playbook: "sme_outreach",
      ticket_id: "tk_1",
      lane: "open",
      synthetic: false,
      source_ref: "test:followup",
      revenue_path: "sme_outreach",
      state: {},
    } as unknown as StoredTask;
    const due = new Date(clock.getTime() + 4 * 86_400_000).toISOString();
    const r = await reg.call(
      "set_followup",
      { due_at: due, reason: "no answer to our reply" },
      { task, role: "writer", step_tools: ["set_followup"] },
    );
    expect(r.dry_run).toBe(false);
    expect(r.result).toMatchObject({ due_at: due, department: "outbound" });
    const [t] = await storage.timers.list({ kind: "followup" });
    expect(t).toMatchObject({ task_id: "task-9", ticket_id: "tk_1", created_by: "task:task-9" });
  });

  it("a due follow-up reaches the inbox and is taken by a run", async () => {
    await follow("task-3", 5);
    later(6);
    await timersTick({ storage, now });
    const r = await runInboxOnce({ storage, departments: depts, handlers: {}, now }, "outbound");
    expect(r).toMatchObject({ ran: true, status: "nothing_sent", events: 1 });
  });
});

describe("schedules", () => {
  it("a daily 08:00 London schedule fires at 08:00 GMT in winter and 08:00 BST (07:00Z) in summer", () => {
    const rec = { every: "day", at: "08:00", tz: "Europe/London" } as const;
    expect(nextOccurrence(rec, new Date("2026-12-15T07:59:00Z")).toISOString()).toBe(
      "2026-12-15T08:00:00.000Z",
    );
    expect(nextOccurrence(rec, new Date("2026-12-15T08:00:00Z")).toISOString()).toBe(
      "2026-12-16T08:00:00.000Z",
    );
    // Clocks go forward on 2027-03-28 at 01:00Z: that morning 08:00 London is 07:00Z.
    expect(nextOccurrence(rec, new Date("2027-03-27T09:00:00Z")).toISOString()).toBe(
      "2027-03-28T07:00:00.000Z",
    );
    // Clocks go back on 2027-10-31 at 01:00Z: that morning 08:00 London is 08:00Z again.
    expect(nextOccurrence(rec, new Date("2027-10-30T09:00:00Z")).toISOString()).toBe(
      "2027-10-31T08:00:00.000Z",
    );
  });

  it("a schedule fires once per due time, then moves on (missed slots fire once, not each)", async () => {
    const departments = withSchedule({ every_minutes: 60 });
    await syncSchedules({ storage, departments, now });
    later(61);
    expect((await timersTick({ storage, now })).fired).toBe(1);
    expect((await timersTick({ storage, now })).fired).toBe(0);
    later(600); // ten slots missed
    expect((await timersTick({ storage, now })).fired).toBe(1);
    const [t] = await storage.timers.list({ kind: "schedule" });
    expect(new Date(t?.due_at ?? 0).getTime()).toBe(clock.getTime() + 60 * 60_000);
  });

  it("the stored schedules follow the specs: added, changed and removed", async () => {
    expect(
      await syncSchedules({ storage, departments: withSchedule({ every_minutes: 60 }), now }),
    ).toEqual({ added: 1, updated: 0, cancelled: 0 });
    expect(
      await syncSchedules({ storage, departments: withSchedule({ every_minutes: 60 }), now }),
    ).toEqual({ added: 0, updated: 0, cancelled: 0 });
    expect(
      await syncSchedules({ storage, departments: withSchedule({ every_minutes: 30 }), now }),
    ).toEqual({ added: 0, updated: 1, cancelled: 0 });
    expect(await syncSchedules({ storage, departments: depts, now })).toEqual({
      added: 0,
      updated: 0,
      cancelled: 1,
    });
  });
});
