import { loadDepartments } from "@ae/config/departments";
import type { Storage } from "@ae/storage";
import { openSqliteStorage } from "@ae/storage/sqlite";
import { beforeEach, describe, expect, it } from "vitest";
import {
  combineOutcomes,
  type DeptHandler,
  type DeptHandlers,
  type InboxDeps,
  recordEvent,
  runErrorText,
  runInboxOnce,
  wakeAt,
} from "../departments/inbox.ts";

/** Departments plan PR 2 (gate 1): the per-department inbox. */

let storage: Storage;
let clock: Date;
const departments = await loadDepartments();
const seen: string[][] = [];
const replyHandler: DeptHandler = async (_ctx, events) => {
  seen.push(events.map((e) => e.source_id));
  return { outcome: "nothing_sent" };
};
const handlers: DeptHandlers = { outbound: { reply_received: replyHandler } };
const deps = (o: Partial<InboxDeps> = {}): InboxDeps => ({
  storage,
  departments,
  handlers,
  now: () => clock,
  ...o,
});
const reply = (source_id: string, extra: { kind?: string } = {}) =>
  recordEvent(storage, {
    department: "outbound",
    source: "smartlead",
    source_id,
    kind: extra.kind ?? "reply_received",
    payload: { webhook_event_id: source_id },
    untrusted: true,
    now: clock,
  });
const later = (minutes: number) => {
  clock = new Date(clock.getTime() + minutes * 60_000);
};

beforeEach(async () => {
  storage = await openSqliteStorage(":memory:");
  clock = new Date("2026-12-15T10:00:00Z");
  seen.length = 0;
});

describe("events (departments PR 2)", () => {
  it("a repeated source id adds one event, not two", async () => {
    expect((await reply("msg-1")).inserted).toBe(true);
    expect((await reply("msg-1")).inserted).toBe(false);
    expect(await storage.deptEvents.list("outbound")).toHaveLength(1);
  });

  it("five quick events become one run, oldest first", async () => {
    for (const id of ["a", "b", "c", "d", "e"]) {
      await reply(id);
      later(0.01);
    }
    const r = await runInboxOnce(deps(), "outbound");
    expect(r).toMatchObject({ ran: true, status: "nothing_sent", events: 5 });
    expect(seen).toEqual([["a", "b", "c", "d", "e"]]);
    expect(await runInboxOnce(deps(), "outbound")).toEqual({ ran: false, reason: "idle" });
    for (const e of await storage.deptEvents.list("outbound")) expect(e.status).toBe("done");
  });

  it("a batch takes at most max_batch events; the rest wait for the next run", async () => {
    const max = departments.get("outbound")?.spec.inbox.max_batch ?? 0;
    for (let i = 0; i < max + 3; i++) await reply(`m${i}`);
    await runInboxOnce(deps(), "outbound");
    await runInboxOnce(deps(), "outbound");
    expect(seen.map((s) => s.length)).toEqual([max, 3]);
  });

  it("while a run is going, a second call doesn't start another (mid-run policy: queue)", async () => {
    await reply("first");
    let release = () => {};
    const blocked = new Promise<void>((r) => {
      release = r;
    });
    const slow: DeptHandler = async (_c, ev) => {
      seen.push(ev.map((e) => e.source_id));
      await blocked;
      return { outcome: "nothing_sent" };
    };
    const d = deps({ handlers: { outbound: { reply_received: slow } } });
    const first = runInboxOnce(d, "outbound");
    await new Promise((r) => setTimeout(r, 20));
    await reply("arrived-mid-run");
    expect(await runInboxOnce(d, "outbound")).toEqual({ ran: false, reason: "busy" });
    release();
    await first;
    await runInboxOnce(d, "outbound");
    expect(seen).toEqual([["first"], ["arrived-mid-run"]]);
  });

  it("a run that throws ends failed; its events are retried, then set aside after max_attempts", async () => {
    await reply("bad");
    const boom: DeptHandler = async () => {
      throw new Error("provider said no to someone@example.com");
    };
    const dead: string[] = [];
    const d = deps({
      handlers: { outbound: { reply_received: boom } },
      onDeadLetter: async (e) => void dead.push(e.source_id),
    });
    const max = departments.get("outbound")?.spec.inbox.max_attempts ?? 0;
    for (let i = 0; i < max; i++) {
      const r = await runInboxOnce(d, "outbound");
      expect(r).toMatchObject({ ran: true, status: "failed" });
      if (r.ran) expect((await storage.deptRuns.get(r.run_id))?.error).not.toContain("@");
    }
    expect(await runInboxOnce(d, "outbound")).toEqual({ ran: false, reason: "idle" });
    expect(dead).toEqual(["bad"]);
    expect((await storage.deptEvents.bySource("smartlead", "bad"))?.status).toBe("failed");
  });

  it("a run whose worker died is noticed by its lease, and its events are retried", async () => {
    await reply("orphan");
    // Simulate a worker that claimed the event and started a run, then vanished.
    const ev = await storage.deptEvents.claim(
      "outbound",
      "dr_dead",
      10,
      "1970-01-01",
      clock.toISOString(),
    );
    await storage.deptRuns.start({
      run_id: "dr_dead",
      department: "outbound",
      event_ids: ev.map((e) => e.event_id),
      spec_hash: "x",
      at: clock.toISOString(),
    });
    expect(await runInboxOnce(deps(), "outbound")).toEqual({ ran: false, reason: "busy" });
    later(16);
    const r = await runInboxOnce(deps(), "outbound");
    expect(r).toMatchObject({ ran: true, status: "nothing_sent", events: 1 });
    expect((await storage.deptRuns.get("dr_dead"))?.status).toBe("failed");
    expect(seen).toEqual([["orphan"]]);
  });

  it("an event kind with no handler ends nothing_sent and isn't retried forever", async () => {
    await reply("odd", { kind: "something_new" });
    const r = await runInboxOnce(deps(), "outbound");
    expect(r).toMatchObject({ ran: true, status: "nothing_sent" });
    expect(await runInboxOnce(deps(), "outbound")).toEqual({ ran: false, reason: "idle" });
  });

  it("every run is logged with its spec hash and steps; untrusted events mark the run untrusted", async () => {
    await reply("x");
    let untrusted: boolean | null = null;
    const h: DeptHandler = async (ctx) => {
      untrusted = ctx.untrusted;
      return { outcome: "deferred" };
    };
    const r = await runInboxOnce(
      deps({ handlers: { outbound: { reply_received: h } } }),
      "outbound",
    );
    if (!r.ran) throw new Error("expected a run");
    const run = await storage.deptRuns.get(r.run_id);
    expect(run?.status).toBe("deferred");
    expect(run?.spec_hash).toBe(departments.get("outbound")?.spec_hash);
    expect(untrusted).toBe(true);
    expect((await storage.deptRuns.steps(r.run_id)).map((s) => s.kind)).toEqual([
      "event",
      "result",
    ]);
    expect((await storage.deptEvents.bySource("smartlead", "x"))?.status).toBe("deferred");
  });

  it("the run log is append-only", async () => {
    await reply("y");
    const r = await runInboxOnce(deps(), "outbound");
    if (!r.ran) throw new Error("expected a run");
    const db = (storage as unknown as { db: { run(s: string): Promise<unknown> } }).db;
    expect(typeof db?.run).toBe("function");
    await expect(db.run("DELETE FROM dept_run_steps")).rejects.toThrow(/append-only/);
    await expect(db.run("UPDATE dept_run_steps SET kind = 'model'")).rejects.toThrow(/append-only/);
  });
});

describe("pure helpers", () => {
  it("deferred beats sent beats nothing_sent", () => {
    expect(combineOutcomes(["nothing_sent", "sent"])).toBe("sent");
    expect(combineOutcomes(["sent", "deferred"])).toBe("deferred");
    expect(combineOutcomes([])).toBe("nothing_sent");
  });
  it("an alarm already set stays, so quick events share one run", () => {
    expect(wakeAt(null, 1000, 30)).toBe(31_000);
    expect(wakeAt(5000, 9000, 30)).toBe(5000);
  });
  it("run errors carry no addresses and stay short", () => {
    const t = runErrorText(new Error(`bad ${"x".repeat(500)} from a@b.co`));
    expect(t).not.toContain("a@b.co");
    expect(t.length).toBeLessThanOrEqual(300);
  });
});
