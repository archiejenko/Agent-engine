import { join } from "node:path";
import { AgentService, fakeModel, handleJob, loadPlaybooks, scheduledJobs } from "@ae/agent-runner";
import { setKillSwitch } from "@ae/infra";
import { openSqliteStorage } from "@ae/storage/sqlite";
import { describe, expect, it } from "vitest";

/**
 * Outbound Phase 2: the Market Map job on the scheduled loop. It always does the free work (cells and
 * registry counts) and never spends while the kill switch is on or the Maps source isn't connected.
 */
describe("map_cells job", () => {
  const setup = async () => {
    const storage = await openSqliteStorage(":memory:");
    const service = new AgentService({
      storage,
      playbooks: await loadPlaybooks(join(import.meta.dirname, "../../../playbooks")),
      model: fakeModel(),
    });
    const rt = {
      service,
      send: async () => {},
      refresh: async () => false,
      now: () => new Date("2026-12-05T10:00:00Z"),
      mapsDownload: async () => {
        throw new Error("no download in this test");
      },
    };
    return { storage, rt };
  };

  it("passes: the cron enqueues it; it defines the pilot cells with registry counts", async () => {
    expect(scheduledJobs().map((j) => j.kind)).toContain("map_cells");
    const { storage, rt } = await setup();
    const r = (await handleJob(rt, { kind: "map_cells" })) as { skipped: string };
    expect(r.skipped).toMatch(/kill switch/);
    const cells = await storage.cells.list({ includeSynthetic: true });
    // 12 pilot regions × 20 categories.
    expect(cells).toHaveLength(240);
    expect(cells.every((c) => c.registry_source !== null)).toBe(true);
    expect(cells.some((c) => c.market === "US" && (c.registry_count ?? 0) > 0)).toBe(true);
    expect(cells.every((c) => c.mapped_at === null)).toBe(true);
  });

  it("fails: with the kill switch off but the Maps source unconnected, nothing is spent", async () => {
    const { storage, rt } = await setup();
    await setKillSwitch(storage, "global", false, "test");
    const r = (await handleJob(rt, { kind: "map_cells" })) as { skipped: string };
    expect(r.skipped).toMatch(/isn't connected/);
    expect(await storage.cellRuns.budgetUsed()).toEqual({ spent: 0, in_flight: 0 });
    expect(await storage.costEvents.range({ from: "2000-01-01", to: "2100-01-01" })).toEqual([]);
  });
});
