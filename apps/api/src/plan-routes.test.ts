import { join } from "node:path";
import { AgentService, fakeModel, handleJob, loadPlaybooks, scheduledJobs } from "@ae/agent-runner";
import { type PlanCellFixture, seedPlanCells } from "@ae/nodes";
import { openSqliteStorage } from "@ae/storage/sqlite";
import { describe, expect, it } from "vitest";
import { createApp } from "./app.ts";

/**
 * Outbound Phase 3: the plan job on the scheduled loop and GET /api/outbound/plan. The job proposes one
 * card and allocates nothing; the view shows it, hides simulated plans unless asked (rule 10), and
 * offers no way to answer except /api/decisions/:id/decide.
 */
const CELL: PlanCellFixture = {
  cell_id: "UK:E08000001:plumber",
  market: "UK",
  region_code: "E08000001",
  region_name: "Bolton",
  rows: 12,
  fit: 10,
  members: { eligible: 10, free_mail: 2 },
};

async function setup(synthetic = false) {
  const storage = await seedPlanCells(await openSqliteStorage(":memory:"), [CELL]);
  const service = new AgentService({
    storage,
    playbooks: await loadPlaybooks(join(import.meta.dirname, "../../../playbooks")),
    model: fakeModel(),
    ...(synthetic ? { synthetic: true } : {}),
  });
  const rt = {
    service,
    send: async () => {},
    refresh: async () => false,
    now: () => new Date("2026-12-06T09:00:00Z"),
  };
  const app = createApp({ runtime: "node", storage: () => storage });
  return { storage, rt, app };
}

describe("plan_outbound job and the plan view", () => {
  it("passes: the cron enqueues it; it opens one plan card and allocates nothing; the view shows it", async () => {
    expect(scheduledJobs().map((j) => j.kind)).toContain("plan_outbound");
    const { storage, rt, app } = await setup();
    const r = (await handleJob(rt, { kind: "plan_outbound" })) as { plan_id: string };
    expect(r.plan_id).toMatch(/^plan_/);
    // Run again: the same card, not a second one.
    await handleJob(rt, { kind: "plan_outbound" });
    expect(await storage.decisions.list({ type: "outbound_plan", limit: 10 })).toHaveLength(1);
    expect((await storage.campaignAllocations.taken()).size).toBe(0);
    const v = (await (await app.request("/api/outbound/plan")).json()) as {
      open: { plan_id: string; campaigns: { allocation: number }[]; decision: { id: string } };
      history: unknown[];
    };
    expect(v.open.plan_id).toBe(r.plan_id);
    expect(v.open.campaigns[0]?.allocation).toBe(10);
    expect(v.history).toHaveLength(1);
  });

  it("fails: the plan view answers nothing (no POST route); a simulated plan is hidden unless asked", async () => {
    const { rt, app } = await setup(true);
    await handleJob(rt, { kind: "plan_outbound" });
    const post = await app.request("/api/outbound/plan", { method: "POST", body: "{}" });
    expect(post.status).toBe(404);
    const hidden = (await (await app.request("/api/outbound/plan")).json()) as {
      open: unknown;
      history: unknown[];
    };
    expect(hidden).toEqual({ open: null, history: [] });
    const shown = (await (await app.request("/api/outbound/plan?synthetic=1")).json()) as {
      open: unknown;
    };
    expect(shown.open).not.toBeNull();
    expect((await app.request("/api/outbound/plan?synthetic=yes")).status).toBe(400);
  });
});
