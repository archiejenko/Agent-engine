import { readFileSync } from "node:fs";
import { join } from "node:path";
import { loadMappingConfig, loadMapsCategories, loadOffersConfig } from "@ae/config";
import { cellDefinitions, ingestCellRows, parseMapsCsv, seedTestOpportunity } from "@ae/nodes";
import type { SqlDriver, Storage } from "@ae/storage";
import { openSqliteStorage } from "@ae/storage/sqlite";
import { describe, expect, it } from "vitest";
import { createApp } from "./app.ts";

/**
 * Outbound Phase 2: the Market Map API. A cell mapped from the sample file (no network), then burn from
 * a campaign allocation, a real sent touch and a suppression; expected margin always labelled assumed.
 */
const BOLTON = "UK:E08000001:plumber";
const CSV = readFileSync(
  join(import.meta.dirname, "../../../packages/ports/fixtures/treg/scrape-sample.csv"),
  "utf8",
);
const POSTCODES: Record<string, string> = {
  "BL1 1AA": "E08000001",
  "BL2 2BB": "E08000001",
  "BL4 3CC": "E08000001",
  "WN1 4DD": "E08000010",
};

async function world(o: { burn?: boolean; synthetic?: boolean } = {}) {
  const storage = await openSqliteStorage(":memory:");
  const cfg = loadMappingConfig();
  const categories = loadMapsCategories();
  await storage.cells.define(cellDefinitions(cfg, categories));
  const cell = await storage.cells.get(BOLTON);
  const region = cfg.regions.find((r) => r.region_code === "E08000001");
  if (!cell || !region) throw new Error("no Bolton plumbers cell");
  const got = await ingestCellRows(
    {
      storage,
      now: () => new Date("2026-12-05T10:00:00Z"),
      synthetic: o.synthetic ?? false,
      ladForPostcode: async (pc) => POSTCODES[pc] ?? null,
    },
    cell,
    region,
    parseMapsCsv(CSV, cfg.free_mail_domains),
    { runId: "run-1", cfg, offers: loadOffersConfig(), categories },
  );
  const m = got.measurements.get(BOLTON);
  if (m) await storage.cells.applyMeasurement({ ...m, mapped_at: "2026-12-05T10:00:00Z" });
  if (o.burn) await addBurn(storage);
  return { storage, app: createApp({ runtime: "node", storage: () => storage }) };
}

async function addBurn(storage: Storage) {
  const members = await storage.cellMembers.forCell(BOLTON);
  const [a, b, c] = members.map((x) => x.business_id);
  const { opportunity_id, channel_id } = await seedTestOpportunity(storage, "opp_map");
  const db = (storage as unknown as { db: SqlDriver }).db;
  for (const [id, state] of [
    [a, "sent"],
    [b, "cooling"],
  ] as const)
    await db.run(
      `INSERT INTO campaign_allocations (opportunity_id, version, business_id, cell_id, origin, state, approval_id, approved_at, updated_at)
       VALUES (?, 1, ?, ?, 'local', ?, 'appr-1', 'x', 'x')`,
      [opportunity_id, id as string, BOLTON, state],
    );
  const touch = (id: string, bid: string, dry: boolean) =>
    storage.touches.add({
      touch_id: id,
      opportunity_id,
      version: 1,
      node_run_id: null,
      business_id: bid,
      contact_id: null,
      channel_id,
      inbox_id: null,
      market: "UK",
      region: null,
      arm_id: null,
      price_arm: null,
      holdout: false,
      basis: "corporate_b2b",
      compliance_pack: "uk@2",
      status: "sent",
      effect_key: null,
      dry_run: dry,
      synthetic: false,
    });
  await touch("t1", a as string, false);
  await touch("t2", b as string, false);
  // A dry-run touch is not a contact: nobody received anything.
  await touch("t3", c as string, true);
  await storage.suppressions.add(`business:${c}`, "opt-out");
}

describe("Market Map API", () => {
  it("passes: the cell list carries counts, the budget and the assumed label", async () => {
    const { app } = await world();
    const res = await app.request("/api/map/cells");
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      cells: { cell_id: string; treg_rows: number | null; mapped_at: string | null }[];
      budget: { budget_gbp: number; left_gbp: number };
      mapped_cells: number;
      assumed: boolean;
    };
    expect(body.cells).toHaveLength(240);
    expect(body.mapped_cells).toBe(1);
    // Archie, 2026-12-07: the Phase 8 run is 33 cells × £1.50 = £49.50 (was £50).
    expect(body.budget).toMatchObject({ budget_gbp: 49.5, left_gbp: 49.5 });
    expect(body.assumed).toBe(true);
    const bolton = body.cells.find((c) => c.cell_id === BOLTON);
    expect(bolton?.treg_rows).toBeGreaterThan(0);
    // An unmapped cell shows no Maps figures (not zeros).
    expect(body.cells.find((c) => c.cell_id !== BOLTON && !c.mapped_at)?.treg_rows).toBeNull();
  });

  it("passes: a cell's detail has registry vs Maps, densities, margins (assumed) and burn", async () => {
    const { app, storage } = await world({ burn: true });
    const res = await app.request(`/api/map/cells/${encodeURIComponent(BOLTON)}`);
    expect(res.status).toBe(200);
    const d = (await res.json()) as {
      cell: { treg_rows: number; densities: Record<string, { share: number }> };
      margins: { offer_id: string; assumed: boolean; ready: boolean }[];
      burn: Record<string, number>;
    };
    const members = await storage.cellMembers.forCell(BOLTON);
    expect(d.cell.treg_rows).toBe(members.length);
    expect(d.cell.densities.no_website).toBeDefined();
    expect(d.margins.every((m) => m.assumed)).toBe(true);
    expect(d.margins.filter((m) => m.ready).map((m) => m.offer_id)).toEqual(["web_build"]);
    expect(d.burn).toEqual({
      mapped: members.length,
      approved: 2,
      contacted: 2,
      cooling_down: 1,
      opted_out: 1,
      never_contacted: members.length - 3,
    });
  });

  it("fails: a malformed cell id is refused; an unknown one is 404", async () => {
    const { app } = await world();
    expect((await app.request("/api/map/cells/DROP%20TABLE")).status).toBe(400);
    expect((await app.request("/api/map/cells/UK:E08000001:nope")).status).toBe(404);
  });

  it("fails: a simulated mapping is hidden unless asked for (rule 10)", async () => {
    const { app } = await world({ synthetic: true });
    const res = await app.request(`/api/map/cells/${encodeURIComponent(BOLTON)}`);
    expect(res.status).toBe(404);
    const list = (await (await app.request("/api/map/cells")).json()) as { mapped_cells: number };
    expect(list.mapped_cells).toBe(0);
    const all = await app.request(`/api/map/cells/${encodeURIComponent(BOLTON)}?synthetic=1`);
    expect(((await all.json()) as { burn: { mapped: number } }).burn.mapped).toBeGreaterThan(0);
  });
});
