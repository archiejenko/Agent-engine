import {
  type InfraConfig,
  loadInfraConfig,
  loadModelsConfig,
  type SystemBudgetsConfig,
} from "@ae/config";
import { FakeBatchModel, FakeModel, type ModelRequest } from "@ae/ports";
import type { CostEventRow, Storage } from "@ae/storage";
import { openSqliteStorage } from "@ae/storage/sqlite";
import { worstCaseGbp } from "@ae/verification";
import { beforeEach, describe, expect, it } from "vitest";
import { BudgetBook, LocalBudgetPort, MapKv } from "../budget.ts";
import { K, SpendCapError } from "../controls.ts";
import { batchedCall, runModelBatches } from "../model-jobs.ts";
import {
  isGatewayModel,
  SpendGateway,
  systemTicketSubject,
  UnchargedCallError,
} from "../spend-gateway.ts";

/**
 * Review fix 1+2 (2026-12-14): every model call goes through ONE gateway that holds its worst case
 * against the global cap, its ticket (or system) budget and its agent cap BEFORE the call runs.
 * Untasked calls charge a named system ticket and are refused when it is used up. Nothing runs
 * unreserved.
 */
const models = loadModelsConfig();
const ALL = { from: "2000-01-01T00:00:00Z", to: "2100-01-01T00:00:00Z" };

const req = (meter: ModelRequest["meter"], user = "Classify this."): ModelRequest => ({
  prompt_id: "p",
  prompt_version: 1,
  role: "checker",
  system: "You classify.",
  user,
  max_tokens: 200,
  meter,
});
/** What one test request holds before it runs (its worst case). */
const WORST = worstCaseGbp(models, req({}));

// Test systems: "tiny" fits about 2.5 calls a month; "hourly" fits about 1.5 calls an hour.
const systems: SystemBudgetsConfig = {
  assumed: true,
  budgets: {
    tiny: { title: "Tiny", playbook: "_test", monthly_gbp: WORST * 2.5 },
    hourly: { title: "Hourly", playbook: "_test", monthly_gbp: 100, per_hour_gbp: WORST * 1.5 },
    roomy: { title: "Roomy", playbook: "_test", monthly_gbp: 100 },
  },
};

let storage: Storage;
let clock: Date;
let infra: InfraConfig;
let fake: FakeModel;
let budget: LocalBudgetPort;
const gateway = (over: Partial<ConstructorParameters<typeof SpendGateway>[0]> = {}) =>
  new SpendGateway({ storage, infra, models, systems, budget, now: () => clock, ...over });

beforeEach(async () => {
  storage = await openSqliteStorage(":memory:");
  clock = new Date("2026-12-14T10:15:00Z");
  infra = structuredClone(loadInfraConfig());
  infra.caps.global_per_day_gbp = 50;
  fake = new FakeModel({ p: () => '{"class":"question","confidence":0.9}' });
  budget = new LocalBudgetPort(new BudgetBook(new MapKv()));
});

const liveRow = (amount: number, at: Date, extra: Partial<CostEventRow> = {}): CostEventRow => ({
  event_id: crypto.randomUUID(),
  at: at.toISOString(),
  run_id: null,
  graph_id: null,
  graph_version: null,
  node_id: null,
  task_id: null,
  opportunity_id: null,
  revenue_path: null,
  shape_fingerprint: null,
  mode: "live",
  category: "model",
  unit: "call",
  quantity: 1,
  unit_price_gbp: amount,
  amount_gbp: amount,
  price_table_version: "test",
  synthetic: false,
  dry_run: false,
  ...extra,
});

describe("one spend gateway (review fix 1+2)", () => {
  it("a call that names no task, ticket or system is refused, and the model never runs", async () => {
    const m = gateway().model(fake);
    await expect(m.complete(req({}))).rejects.toBeInstanceOf(UnchargedCallError);
    await expect(m.complete(req(undefined))).rejects.toBeInstanceOf(UnchargedCallError);
    await expect(m.complete(req({ task_id: "no-such-task" }))).rejects.toBeInstanceOf(
      UnchargedCallError,
    );
    await expect(m.complete(req({ system: "not_configured" }))).rejects.toBeInstanceOf(
      UnchargedCallError,
    );
    expect(fake.calls).toHaveLength(0);
    expect(await storage.costEvents.range(ALL)).toHaveLength(0);
  });

  it("a system call is charged to this month's system ticket, created once; next month gets a new one", async () => {
    const m = gateway().model(fake);
    await m.complete(req({ system: "roomy" }));
    await m.complete(req({ system: "roomy" }));
    const t = await storage.tickets.bySubject(systemTicketSubject("roomy", clock), "task");
    expect(t?.ticket_id).toBe("tkt_sys_roomy_202612");
    expect(t?.budget_cap_gbp).toBe(100);
    const events = await storage.costEvents.range(ALL);
    expect(events).toHaveLength(2);
    expect(events.every((e) => e.ticket_id === "tkt_sys_roomy_202612")).toBe(true);
    // The hold was taken and settled at the real price.
    clock = new Date("2027-01-02T09:00:00Z");
    await m.complete(req({ system: "roomy" }));
    expect(
      (await storage.tickets.bySubject(systemTicketSubject("roomy", clock), "task"))?.ticket_id,
    ).toBe("tkt_sys_roomy_202701");
  });

  it("the worst case is held BEFORE the call: a cap with less room than the worst case refuses, even if the call would have been cheap", async () => {
    infra.caps.global_per_day_gbp = WORST * 0.9;
    const m = gateway().model(fake);
    await expect(m.complete(req({ system: "roomy" }))).rejects.toBeInstanceOf(SpendCapError);
    expect(fake.calls).toHaveLength(0);
    // A full GLOBAL cap is shared: the queue pauses and Archie is alerted (guardrail 6).
    expect(await storage.controls.get(K.budgetPaused)).toBe(true);
    // Review M1: never the safety pause's key.
    expect(await storage.controls.get(K.queuePaused)).not.toBe(true);
    expect((await storage.alerts.list({ limit: 10 })).some((a) => a.kind === "spend_cap")).toBe(
      true,
    );
  });

  it("a used-up system budget refuses the call and blocks its ticket (Archie can top it up)", async () => {
    const m = gateway().model(fake);
    let ran = 0;
    for (let i = 0; i < 6; i++) {
      try {
        await m.complete(req({ system: "tiny" }));
        ran++;
      } catch (e) {
        expect(e).toBeInstanceOf(SpendCapError);
      }
    }
    // The fake's real price is far below its worst case, so more than 2 calls fit, but never more
    // than the cap allows once every hold is counted at its worst case.
    const spent = (await storage.costEvents.range(ALL)).reduce((s, e) => s + e.amount_gbp, 0);
    expect(spent).toBeLessThanOrEqual(WORST * 2.5);
    expect(ran).toBeGreaterThanOrEqual(2);
    expect(fake.calls).toHaveLength(ran);
    // Fill the rest of the month on the ledger: now every call is refused and the ticket is blocked.
    await storage.costEvents.add(
      liveRow(WORST * 2.5, clock, { ticket_id: "tkt_sys_tiny_202612", playbook: "_test" }),
    );
    await expect(m.complete(req({ system: "tiny" }))).rejects.toBeInstanceOf(SpendCapError);
    expect((await storage.tickets.get("tkt_sys_tiny_202612"))?.status).toBe("blocked");
    // A full system ticket stops only its own calls; the queue runs on.
    expect(await storage.controls.get(K.budgetPaused)).not.toBe(true);
  });

  it("an hourly system cap (inbound replies) refuses within the hour and opens again next hour", async () => {
    const m = gateway().model(fake);
    // Fill most of this hour on the ledger, as a flood of replies would.
    await storage.costEvents.add(
      liveRow(WORST * 1.2, clock, { ticket_id: "tkt_sys_hourly_202612", playbook: "_test" }),
    );
    await expect(m.complete(req({ system: "hourly" }))).rejects.toBeInstanceOf(SpendCapError);
    expect(fake.calls).toHaveLength(0);
    expect(await storage.controls.get(K.budgetPaused)).not.toBe(true);
    clock = new Date("2026-12-14T11:01:00Z");
    await m.complete(req({ system: "hourly" }));
    expect(fake.calls).toHaveLength(1);
  });

  it("the hourly cap still applies when the call also names a ticket", async () => {
    const m = gateway().model(fake);
    await m.complete(req({ system: "hourly" })); // creates the system ticket
    await storage.costEvents.add(
      liveRow(WORST * 1.5, clock, { ticket_id: "tkt_sys_hourly_202612" }),
    );
    await expect(
      m.complete(req({ system: "hourly", ticket_id: "tkt_sys_hourly_202612" })),
    ).rejects.toBeInstanceOf(SpendCapError);
  });

  it("the budget's counter sees spend written to cost_events after its first use (budget.ts fix)", async () => {
    infra.caps.global_per_day_gbp = WORST * 3;
    const m = gateway().model(fake);
    await m.complete(req({ system: "roomy" })); // the book now has a global:<day> counter
    // Spend written elsewhere (another Worker, a paid tool, a batch collect) after that first read.
    await storage.costEvents.add(liveRow(WORST * 2.5, clock, { playbook: "elsewhere" }));
    await expect(m.complete(req({ system: "roomy" }))).rejects.toBeInstanceOf(SpendCapError);
    expect(fake.calls).toHaveLength(1);
  });

  it("two calls at once can't both pass a cap that holds one worst case (holds are all or nothing)", async () => {
    infra.caps.global_per_day_gbp = WORST * 1.5;
    let release: () => void = () => {};
    const gate = new Promise<void>((r) => {
      release = r;
    });
    const slow = {
      name: "slow",
      complete: async (r: ModelRequest) => {
        await gate;
        return fake.complete(r);
      },
    };
    const m = gateway().model(slow);
    const a = m.complete(req({ system: "roomy" }));
    const b = m.complete(req({ system: "roomy" }));
    const settled = Promise.allSettled([a, b]);
    // Let both reach their hold, then let the model answer.
    await new Promise((r) => setTimeout(r, 20));
    release();
    const [ra, rb] = await settled;
    const ok = [ra, rb].filter((r) => r.status === "fulfilled");
    expect(ok).toHaveLength(1);
    expect(fake.calls).toHaveLength(1);
  });

  it("a failed call releases its hold (nothing spent, room comes back)", async () => {
    infra.caps.global_per_day_gbp = WORST * 1.5;
    const broken = {
      name: "broken",
      complete: async () => {
        throw new Error("upstream 500");
      },
    };
    await expect(
      gateway()
        .model(broken)
        .complete(req({ system: "roomy" })),
    ).rejects.toThrow("upstream 500");
    await gateway()
      .model(fake)
      .complete(req({ system: "roomy" }));
    expect(fake.calls).toHaveLength(1);
  });

  it("wrapping: a gateway model is returned as is; an already-metered model is refused", async () => {
    const gw = gateway();
    const m = gw.model(fake);
    expect(isGatewayModel(m)).toBe(true);
    expect(gw.model(m)).toBe(m);
    const { meteredModel } = await import("@ae/verification");
    expect(() => gw.model(meteredModel(fake, { storage, models }))).toThrow(/already metered/);
  });

  it("planner, probe and real-model sandbox spend count against the caps; synthetic sandbox does not", async () => {
    await storage.costEvents.add(liveRow(1, clock, { mode: "planner" }));
    await storage.costEvents.add(liveRow(2, clock, { mode: "probe" }));
    await storage.costEvents.add(liveRow(4, clock, { mode: "sandbox", synthetic: false }));
    await storage.costEvents.add(liveRow(8, clock, { mode: "sandbox", synthetic: true }));
    expect(await storage.costEvents.spendSince("2026-12-14T00:00:00Z")).toBeCloseTo(7, 9);
  });
});

describe("Batch API items go through the same gateway (review fix 1+2)", () => {
  const batchReq = (meter: ModelRequest["meter"]): ModelRequest => ({
    ...req(meter),
    prompt_id: "p",
    urgency: "batch",
    cache: "1h",
  });
  const job = (id: string) => ({
    custom_id: id,
    run_id: "run1",
    node_ref: "n@1",
    attempt: 1,
    synthetic: false,
  });

  it("an item that names nobody is failed, never submitted", async () => {
    const batch = new FakeBatchModel(fake);
    await batchedCall(storage, batchReq({}), job("u1"));
    const tick = await runModelBatches(storage, batch, { gateway: gateway() });
    expect(tick.failed).toBe(1);
    expect(tick.submitted).toBe(0);
    expect(fake.calls).toHaveLength(0);
  });

  it("an item over the cap stays queued (not submitted, nothing spent) until there is room", async () => {
    infra.caps.global_per_day_gbp = WORST * 0.5;
    const batch = new FakeBatchModel(fake);
    await batchedCall(storage, batchReq({ system: "roomy" }), job("c1"));
    const tick = await runModelBatches(storage, batch, { gateway: gateway() });
    expect(tick).toMatchObject({ submitted: 0, refused: 1 });
    expect(fake.calls).toHaveLength(0);
    expect((await batchedCall(storage, batchReq({ system: "roomy" }), job("c1"))).status).toBe(
      "waiting",
    );
    // Room again (next day): it goes out and is charged to the system ticket.
    clock = new Date("2026-12-15T10:00:00Z");
    infra.caps.global_per_day_gbp = 50;
    await storage.controls.set(K.budgetPaused, false, "test");
    const next = await runModelBatches(storage, batch, { gateway: gateway() });
    expect(next).toMatchObject({ submitted: 1, finished: 1 });
    const cost = (await storage.costEvents.range(ALL)).at(-1);
    expect(cost?.ticket_id).toBe("tkt_sys_roomy_202612");
  });
});
