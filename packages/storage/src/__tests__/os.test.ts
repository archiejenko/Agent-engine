import type { AgentAction } from "@ae/contracts";
import { describe, expect, it } from "vitest";
import { migrate, rollback } from "../migrate.ts";
import {
  loadDownMigrations,
  loadMigrations,
  migrationsDirFor,
  migrationsDownDirFor,
} from "../migrations-fs.ts";
import { openSqliteStorage, sqliteDriver } from "../sqlite.ts";

const entity = (id: string, sic: string[], lad: string | null) => ({
  entity_id: id,
  name: `Co ${id}`,
  name_normalised: `co ${id}`,
  postcode: null,
  lad_code: lad,
  company_status: "active",
  accounts_category: null,
  sic_codes: sic,
  charges_count: null,
  incorporation_date: null,
});

const action = (over: Partial<AgentAction> = {}): AgentAction => ({
  action_id: "a1",
  at: "2026-11-27T12:00:00.000Z",
  run_id: "r1",
  graph_id: null,
  node_id: "n1",
  task_id: null,
  mission_id: "m1",
  mission_kind: "opportunity",
  entity_id: "00000001",
  step: "read",
  agent: "Reader",
  phase: "start",
  action: "Reading the website",
  reasons: [],
  quote_ref: null,
  cost_gbp: 0,
  synthetic: false,
  dry_run: true,
  ...over,
});

describe("M0 migrations (facts 0006, telemetry 0005)", () => {
  it("apply and reverse cleanly", async () => {
    for (const [store, name, table] of [
      ["facts", "0006_sector_place", "entities"],
      ["telemetry", "0005_agent_actions", "agent_actions"],
    ] as const) {
      const db = sqliteDriver(":memory:");
      await migrate(db, loadMigrations(migrationsDirFor(store)));
      const cols = async () =>
        (await db.all<{ name: string }>(`SELECT name FROM pragma_table_info('${table}')`)).map(
          (c) => c.name,
        );
      if (table === "entities") expect(await cols()).toContain("sector");
      else expect(await cols()).toContain("seq");
      const m = loadMigrations(migrationsDirFor(store)).find((x) => x.name.startsWith(name));
      if (!m) throw new Error(`no migration ${name}`);
      await rollback(db, m, loadDownMigrations(migrationsDownDirFor(store)).get(m.name) as string);
      if (table === "entities") expect(await cols()).not.toContain("sector");
      else expect(await cols()).toEqual([]);
    }
  });
});

describe("sectorPlace", () => {
  it("pages pending companies by id, writes idempotently and reports coverage", async () => {
    const s = await openSqliteStorage(":memory:");
    const run = await s.runs.start({ kind: "universe" });
    await s.entities.upsertMany(
      [
        entity("00000001", ["86230"], "E08000003"),
        entity("00000002", ["62012"], null),
        entity("00000003", ["43220"], "E06000001"),
      ],
      run.run_id,
    );
    const first = await s.sectorPlace.pending(1, "", 2);
    expect(first.map((r) => r.entity_id)).toEqual(["00000001", "00000002"]);
    expect(first[0]).toEqual({
      entity_id: "00000001",
      sic_codes: ["86230"],
      lad_code: "E08000003",
    });
    const row = {
      entity_id: "00000001",
      sector: "dental",
      place: "Manchester",
      place_kind: "borough" as const,
      sector_map_version: 1,
      place_source: "lad:E08000003",
    };
    await s.sectorPlace.setMany([row]);
    await s.sectorPlace.setMany([row]);
    expect(await s.sectorPlace.get("00000001")).toEqual(row);
    // Resumes after the last id; the done company is no longer pending at this map version...
    expect((await s.sectorPlace.pending(1, "00000001", 10)).map((r) => r.entity_id)).toEqual([
      "00000002",
      "00000003",
    ]);
    expect((await s.sectorPlace.pending(1, "", 10)).map((r) => r.entity_id)).toEqual([
      "00000002",
      "00000003",
    ]);
    // ...but a newer map version makes it pending again.
    expect((await s.sectorPlace.pending(2, "", 10)).map((r) => r.entity_id)).toContain("00000001");
    expect(await s.sectorPlace.coverage()).toEqual({
      total: 3,
      with_sector: 1,
      with_place: 1,
      by_sector: { dental: 1 },
    });
  });
});

describe("agentActions", () => {
  it("appends once per action_id and streams after a cursor, hiding simulated rows by default", async () => {
    const s = await openSqliteStorage(":memory:");
    await s.agentActions.append(action());
    await s.agentActions.append(action());
    await s.agentActions.append(action({ action_id: "a2", synthetic: true }));
    expect(await s.agentActions.lastSeq()).toBe(2);
    expect((await s.agentActions.since(0, 10)).map((a) => a.action_id)).toEqual(["a1"]);
    expect(
      (await s.agentActions.since(0, 10, { includeSynthetic: true })).map((a) => a.action_id),
    ).toEqual(["a1", "a2"]);
    expect(await s.agentActions.since(2, 10, { includeSynthetic: true })).toEqual([]);
  });

  it("an action is open until the same run and node ends or fails it", async () => {
    const s = await openSqliteStorage(":memory:");
    await s.agentActions.append(action());
    await s.agentActions.append(
      action({ action_id: "b1", node_id: "n2", at: "2026-11-27T12:00:05.000Z" }),
    );
    expect((await s.agentActions.open("2026-11-27T11:58:00.000Z")).map((a) => a.action_id)).toEqual(
      ["b1", "a1"],
    );
    await s.agentActions.append(
      action({
        action_id: "a1-end",
        phase: "end",
        at: "2026-11-27T12:00:10.000Z",
        reasons: [
          { code: "no_https", text: "The site has no secure connection" },
          { code: "old_copyright", text: "Copyright line says 2014" },
        ],
      }),
    );
    expect((await s.agentActions.open("2026-11-27T11:58:00.000Z")).map((a) => a.action_id)).toEqual(
      ["b1"],
    );
    // Older than the live window: not counted as acting now.
    expect(await s.agentActions.open("2026-11-27T12:01:00.000Z")).toEqual([]);
    const end = (await s.agentActions.latest(1))[0];
    expect(end?.reasons).toHaveLength(2);
    expect(await s.agentActions.prune("2026-11-27T12:00:06.000Z")).toBe(2);
  });
});
