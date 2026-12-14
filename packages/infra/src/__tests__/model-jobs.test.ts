import { loadModelsConfig } from "@ae/config";
import { costGbp, FakeBatchModel, FakeModel, type ModelRequest } from "@ae/ports";
import type { Storage } from "@ae/storage";
import { openSqliteStorage } from "@ae/storage/sqlite";
import { beforeEach, describe, expect, it } from "vitest";
import { batchedCall, CUSTOM_ID, customIdFor, runModelBatches } from "../model-jobs.ts";

/** v4 Phase 3: batched model calls (PLAN.md §10). */
const req = (user = "Brief: Acme"): ModelRequest => ({
  prompt_id: "write_message",
  prompt_version: 1,
  role: "writer",
  system: "System and template (cached).",
  user,
  max_tokens: 400,
  urgency: "batch",
  cache: "1h",
  // Every batched call is charged somewhere before it is submitted (review fix 1+2): graph nodes
  // charge their task; this test charges a named system budget.
  meter: { mode: "sandbox", synthetic: true, system: "planner" },
});
const job = (custom_id = "n_run1_write_message_1") => ({
  custom_id,
  run_id: "run1",
  node_ref: "write_message@1",
  attempt: 1,
  synthetic: true,
});

let storage: Storage;
let model: FakeModel;
let batch: FakeBatchModel;
beforeEach(async () => {
  storage = await openSqliteStorage(":memory:");
  model = new FakeModel({ write_message: () => "Hello Acme" });
  batch = new FakeBatchModel(model);
});

describe("batched model calls (v4 Phase 3)", () => {
  it("first ask waits; the batch job submits it; the next ask gets the result", async () => {
    expect(await batchedCall(storage, req(), job())).toEqual({ status: "waiting" });
    expect(model.calls).toHaveLength(0); // nothing calls the model directly
    const tick = await runModelBatches(storage, batch);
    expect(tick).toEqual({ submitted: 1, batches: 1, finished: 1, failed: 0, refused: 0 });
    const r = await batchedCall(storage, req(), job());
    expect(r.status).toBe("done");
    expect(r.status === "done" && r.result.text).toBe("Hello Acme");
  });

  it("one attempt is one paid call: asking again, or running the job again, never calls the model twice", async () => {
    await batchedCall(storage, req(), job());
    await batchedCall(storage, req(), job());
    await runModelBatches(storage, batch);
    await runModelBatches(storage, batch);
    await batchedCall(storage, req(), job());
    expect(model.calls).toHaveLength(1);
    expect([...batch.batches.values()].flat()).toHaveLength(1);
  });

  it("the same attempt asking something different is a recorded failure, not a second call", async () => {
    await batchedCall(storage, req("Brief: A"), job());
    const r = await batchedCall(storage, req("Brief: B"), job());
    expect(r).toEqual({ status: "failed", error: "request_changed_for_same_attempt" });
  });

  it("many nodes' calls go out as ONE batch", async () => {
    for (let i = 0; i < 5; i++) await batchedCall(storage, req(`Brief ${i}`), job(`n_run${i}_x_1`));
    const tick = await runModelBatches(storage, batch);
    expect(tick.batches).toBe(1);
    expect(tick.submitted).toBe(5);
  });

  it("custom ids follow the Batch API's rule; customIdFor always makes a valid one", async () => {
    await expect(batchedCall(storage, req(), job("run1:x@1:1"))).rejects.toThrow(/bad custom_id/);
    const id = await customIdFor("0123456789abcdef0123456789abcdef", "write_message@1", 2);
    expect(id).toMatch(CUSTOM_ID);
    expect(id).not.toBe(
      await customIdFor("0123456789abcdef0123456789abcdef", "write_message@1", 1),
    );
  });

  it("only batch work may be queued", async () => {
    await expect(batchedCall(storage, { ...req(), urgency: "realtime" }, job())).rejects.toThrow(
      /only batch work/,
    );
  });

  it("cost: one event per finished call at the batch price (50%), priced as the role's model on fakes", async () => {
    await batchedCall(storage, req(), job());
    await runModelBatches(storage, batch);
    const done = await storage.modelJobs.get(job().custom_id);
    const models = loadModelsConfig();
    const price = models.prices[models.roles.writer.model];
    const result = done?.result as
      | { usage: { input_tokens: number; output_tokens: number } }
      | undefined;
    if (!result) throw new Error("no result");
    const usage = result.usage;
    expect(done?.cost_gbp).toBeCloseTo(
      costGbp(usage, price as never, models.usd_to_gbp, { batch: true, cacheTtl: "1h" }),
      12,
    );
    expect(done?.cost_gbp).toBeGreaterThan(0);
    const ev = (await storage.costEvents.range({ from: "2000-01-01", to: "2100-01-01" })).filter(
      (e) => e.unit.startsWith("batch:write_message@1"),
    );
    expect(ev).toHaveLength(1);
    expect(ev[0]?.mode).toBe("sandbox");
    expect(ev[0]?.synthetic).toBe(true);
  });

  it("a failed item is recorded as a failure the node can read", async () => {
    const failing = new FakeBatchModel(new FakeModel({}));
    await batchedCall(storage, req(), job());
    const tick = await runModelBatches(storage, failing);
    expect(tick.failed).toBe(1);
    const r = await batchedCall(storage, req(), job());
    expect(r.status).toBe("failed");
  });
});
