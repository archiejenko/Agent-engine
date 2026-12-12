import { join } from "node:path";
import { AgentService, fakeModel, handleJob, loadPlaybooks, scheduledJobs } from "@ae/agent-runner";
import { endPhase, setKillSwitch } from "@ae/infra";
import { FakeRestToolClient } from "@ae/ports";
import { openSqliteStorage } from "@ae/storage/sqlite";
import { SourceRegistry } from "@ae/verification";
import { describe, expect, it } from "vitest";
import { createApp } from "./app.ts";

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

  it("fails: Phase 8 preflight — switches off and source connected, but key unsaved and tools unpinned: nothing is spent", async () => {
    const { storage, rt } = await setup();
    await setKillSwitch(storage, "global", false, "test");
    const sources = new SourceRegistry({ storage, fetchers: {} });
    await sources.sync();
    await sources.connect("treg_local_business", "phase 8 test");
    const r = (await handleJob(rt, { kind: "map_cells" })) as { skipped: string };
    expect(r.skipped).toMatch(/^preflight: /);
    expect(r.skipped).toMatch(/TREG_API_TOKEN saved/);
    expect(r.skipped).toMatch(/not pinned: maps_scrape_validate/);
    expect(r.skipped).toMatch(/sme_outreach own switch ON/);
    expect(await storage.cellRuns.budgetUsed()).toEqual({ spent: 0, in_flight: 0 });
    expect(await storage.costEvents.range({ from: "2000-01-01", to: "2100-01-01" })).toEqual([]);
    // The temporary-tier card is open for Archie (it changes nothing until he decides), once.
    const open = (await storage.decisions.list({ status: "open", limit: 100 })).filter(
      (d) => d.type === "spend_tier",
    );
    expect(open.map((d) => d.source_ref)).toEqual(["spend_tier:market_map:S2"]);
    await handleJob(rt, { kind: "map_cells" });
    expect(
      (await storage.decisions.list({ status: "open", limit: 100 })).filter(
        (d) => d.type === "spend_tier",
      ),
    ).toHaveLength(1);
  });

  it("passes: the temporary-tier card opens on the first tick even with the kill switch on, and changes nothing", async () => {
    const { storage, rt } = await setup();
    const r = (await handleJob(rt, { kind: "map_cells" })) as { skipped: string };
    expect(r.skipped).toMatch(/kill switch/);
    const open = (await storage.decisions.list({ status: "open", limit: 100 })).filter(
      (d) => d.type === "spend_tier",
    );
    expect(open.map((d) => [d.source_ref, d.safe_default])).toEqual([
      ["spend_tier:market_map:S2", "keep"],
    ]);
    expect(await storage.controls.get("spend_tier:market_map")).toBeNull();
  });

  it("passes: once Phase 8's end is recorded, the preflight no longer gates the job and no tier card opens", async () => {
    const { storage, rt } = await setup();
    await endPhase(storage, "outbound_8", "test", "2026-12-05T09:00:00Z");
    await setKillSwitch(storage, "global", false, "test");
    const r = (await handleJob(rt, { kind: "map_cells" })) as { skipped: string };
    // Back to the pre-Phase-8 gates (here: the source isn't connected).
    expect(r.skipped).toMatch(/isn't connected/);
    expect(
      (await storage.decisions.list({ status: "open", limit: 100 })).filter(
        (d) => d.type === "spend_tier",
      ),
    ).toEqual([]);
  });

  it("fails: after End Phase 8 the scheduled job makes zero map calls, even with budget left and everything else set", async () => {
    const storage = await openSqliteStorage(":memory:");
    const rest = new FakeRestToolClient({});
    const service = new AgentService({
      storage,
      playbooks: await loadPlaybooks(join(import.meta.dirname, "../../../playbooks")),
      model: fakeModel(),
      rest,
    });
    const rt = {
      service,
      send: async () => {},
      refresh: async () => false,
      now: () => new Date("2026-12-09T10:00:00Z"),
      mapsDownload: async () => {
        throw new Error("no download in this test");
      },
    };
    await setKillSwitch(storage, "global", false, "test");
    const sources = new SourceRegistry({ storage, fetchers: {} });
    await sources.sync();
    await sources.connect("treg_local_business", "phase 8 test");
    const app = createApp({ runtime: "node", storage: () => storage });
    const r = await app.request("/api/map/phase8/end", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ confirm: "end phase 8" }),
    });
    expect(r.status).toBe(200);
    for (let i = 0; i < 3; i++) {
      const out = (await handleJob(rt, { kind: "map_cells" })) as { skipped: string };
      expect(out.skipped).toMatch(/kill switch on/);
    }
    expect(rest.calls).toEqual([]);
    expect(await storage.cellRuns.budgetUsed()).toEqual({ spent: 0, in_flight: 0 });
    expect(await storage.costEvents.range({ from: "2000-01-01", to: "2100-01-01" })).toEqual([]);
    // Archie switches market_map back on: the Phase 8 config still maps nothing (a newly approved plan
    // must replace it), and no run is started or resumed.
    await setKillSwitch(storage, { playbook: "market_map" }, false, "archie");
    const after = (await handleJob(rt, { kind: "map_cells" })) as { stopped: string | null };
    expect(after.stopped).toMatch(/newly approved plan/);
    expect(rest.calls).toEqual([]);
    expect(await storage.cellRuns.inFlight()).toEqual([]);
    expect(await storage.cellRuns.budgetUsed()).toEqual({ spent: 0, in_flight: 0 });
  });

  it("fails: during a first load the scheduled job writes nothing at all, even with every switch off", async () => {
    const { storage, rt } = await setup();
    await setKillSwitch(storage, "global", false, "test");
    await storage.controls.set(
      "first_load:in_progress",
      { load_id: "load-x", started_at: "2026-12-05T09:00:00Z" },
      "prod:first-load",
    );
    const r = (await handleJob(rt, { kind: "map_cells" })) as { skipped: string };
    expect(r.skipped).toMatch(/first load is in progress \(load load-x/);
    // Not even the free work: no cell definitions, no registry counts, no tier card.
    expect(await storage.cells.list({ includeSynthetic: true })).toEqual([]);
    expect(await storage.decisions.list({ type: "spend_tier" })).toEqual([]);
  });
});
