import { K, spendTier } from "@ae/infra";
import { openSqliteStorage } from "@ae/storage/sqlite";
import { describe, expect, it } from "vitest";
import { createApp } from "./app.ts";

/**
 * Outbound Phase 8 preflight on the dashboard (Archie, 2026-12-07): GET /api/map/preflight shows the
 * same checks the map_cells job runs, with "waiting for CH data" on held UK cells; POST
 * /api/map/phase8/end records the phase's end (only ever safer: the temporary tier reverts).
 */
async function world() {
  const storage = await openSqliteStorage(":memory:");
  return { storage, app: createApp({ runtime: "node", storage: () => storage }) };
}

describe("GET /api/map/preflight", () => {
  it("passes: a fresh deployment shows the 33 cells, UK ones waiting for CH data, and fails closed", async () => {
    const { app } = await world();
    const r = await app.request("/api/map/preflight");
    expect(r.status).toBe(200);
    const p = (await r.json()) as {
      active: boolean;
      pass: boolean;
      cells: { market: string; label: string }[];
      checks: { id: string; pass: boolean; required: boolean }[];
      budget: { approved_gbp: number };
    };
    expect(p.active).toBe(true);
    expect(p.pass).toBe(false);
    expect(p.cells).toHaveLength(33);
    expect(p.budget.approved_gbp).toBe(49.5);
    expect(p.cells.filter((c) => c.label === "waiting for CH data")).toHaveLength(21);
    expect(p.cells.filter((c) => c.market === "US").every((c) => c.label === "ready")).toBe(true);
    const failed = p.checks.filter((c) => c.required && !c.pass).map((c) => c.id);
    for (const id of ["key:TREG_API_TOKEN", "source:treg_local_business", "pins", "global_switch"])
      expect(failed).toContain(id);
    // The body never carries a key value or a key field beyond its name.
    expect(JSON.stringify(p)).not.toMatch(/value/i);
  });
});

describe("POST /api/map/phase8/end", () => {
  it("fails: without the exact confirmation phrase nothing is recorded", async () => {
    const { app, storage } = await world();
    for (const body of [{}, { confirm: "yes" }, { confirm: "end phase 8", extra: 1 }]) {
      const r = await app.request("/api/map/phase8/end", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
      });
      expect(r.status).toBe(400);
    }
    expect(await storage.controls.get(K.phaseEnded("outbound_8"))).toBeNull();
  });

  it("passes: recording the end makes the preflight inactive and reverts a temporary tier", async () => {
    const { app, storage } = await world();
    await storage.controls.set(K.spendTier("market_map"), "S2", "test");
    await storage.controls.set(
      K.spendTierExpiry("market_map"),
      { reverts_to: "S0", until_phase: "outbound_8", by_date: "2099-01-01T00:00:00Z" },
      "test",
    );
    const r = await app.request("/api/map/phase8/end", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ confirm: "end phase 8" }),
    });
    expect(await r.json()).toEqual({ ended: true, already: false, cancelled: [] });
    expect(await spendTier(storage, "market_map")).toBe("S0");
    // Same action (Archie, 2026-12-09): market_map's own kill switch is ON.
    expect(await storage.controls.get(K.playbook("market_map"))).toBe(true);
    const p = (await (await app.request("/api/map/preflight")).json()) as { active: boolean };
    expect(p.active).toBe(false);
  });
});
