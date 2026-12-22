import { mkdtempSync, readdirSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Database from "better-sqlite3";
import { describe, expect, it } from "vitest";
import type { SqlDriver } from "../driver.ts";
import { LOCAL_RUNTIME_SCHEMA } from "../local-runtime.ts";
import { migrate, rollback } from "../migrate.ts";
import {
  loadDownMigrations,
  loadMigrations,
  migrationsDirFor,
  migrationsDownDirFor,
} from "../migrations-fs.ts";
import {
  CrossStoreError,
  D1_STORES,
  PLACEMENT,
  routedDriver,
  type Store,
  storeOf,
  tablesIn,
} from "../placement.ts";
import { RUN_STORE_SCHEMA } from "../run-store.ts";
import { openSqliteStorage, sqliteDriver, storePaths } from "../sqlite.ts";

/** The one clause facts 0011 (erasure, 2026-12-22) added to claims_no_update, as the migration writes it. */
const ERASURE_WHEN =
  readFileSync(join(migrationsDirFor("facts"), "0011_claim_redaction.sql"), "utf8").match(
    /\nWHEN NOT \([\s\S]*?\n\)\n/,
  )?.[0] ?? "<clause missing>";

async function schemaOf(d: SqlDriver) {
  const tables = (
    await d.all<{ name: string }>(
      "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' AND name <> 'd1_migrations' ORDER BY name",
    )
  ).map((r) => r.name);
  const fks: { from: string; to: string }[] = [];
  for (const t of tables)
    for (const f of await d.all<{ table: string }>(`PRAGMA foreign_key_list(${t})`))
      fks.push({ from: t, to: f.table });
  return { tables, fks };
}

async function migratedStores() {
  const out = {} as Record<Store, SqlDriver>;
  for (const st of D1_STORES) {
    out[st] = sqliteDriver(":memory:");
    await migrate(out[st], loadMigrations(migrationsDirFor(st)));
  }
  out.local = sqliteDriver(":memory:");
  await out.local.batch(LOCAL_RUNTIME_SCHEMA.map((sql) => ({ sql })));
  await out.core.batch(RUN_STORE_SCHEMA.map((sql) => ({ sql }))); // beside core in tests
  return out;
}

describe("placement (data layer plan, step 2)", () => {
  it("every table is in exactly one store, and the map lists nothing that doesn't exist", async () => {
    const stores = await migratedStores();
    const seen = new Map<string, Store>();
    for (const [st, d] of Object.entries(stores) as [Store, SqlDriver][])
      for (const t of (await schemaOf(d)).tables) {
        expect(seen.has(t), `${t} is in ${seen.get(t)} and ${st}`).toBe(false);
        seen.set(t, st);
        expect(PLACEMENT[t], t).toBe(st);
      }
    expect([...seen.keys()].sort()).toEqual(Object.keys(PLACEMENT).sort());
  });

  it("no foreign key crosses a store", async () => {
    const stores = await migratedStores();
    for (const [st, d] of Object.entries(stores) as [Store, SqlDriver][])
      for (const fk of (await schemaOf(d)).fks)
        expect(PLACEMENT[fk.to], `${st}: ${fk.from} → ${fk.to}`).toBe(st);
  });

  it("no SQL string in the storage package touches two stores", () => {
    const dir = join(import.meta.dirname, "..");
    let scanned = 0;
    for (const f of readdirSync(dir).filter((x) => x.endsWith(".ts"))) {
      const src = readFileSync(join(dir, f), "utf8");
      for (const m of src.matchAll(/(["`])((?:\\.|(?!\1)[\s\S])*?)\1/g)) {
        const sql = m[2] as string;
        if (!/\b(SELECT|INSERT|UPDATE|DELETE)\b/.test(sql) || !/\b(FROM|INTO|UPDATE)\b/.test(sql))
          continue;
        scanned++;
        expect(() => storeOf(sql), `${f}: ${sql.slice(0, 80)}`).not.toThrow();
      }
    }
    expect(scanned).toBeGreaterThan(300);
  });

  it("routes by table, and refuses a statement or a batch that spans two stores", async () => {
    expect(
      tablesIn("SELECT * FROM claims c JOIN verified_facts f ON f.entity_id = c.entity_id"),
    ).toEqual(["claims", "verified_facts"]);
    expect(storeOf("SELECT * FROM run_log WHERE task_id = ?")).toBe("telemetry");
    expect(storeOf("PRAGMA foreign_keys")).toBe("core");
    expect(() => storeOf("SELECT * FROM run_log JOIN tasks USING (task_id)")).toThrow(
      CrossStoreError,
    );
    const s = await migratedStores();
    const r = routedDriver({ core: s.core, facts: s.facts, telemetry: s.telemetry });
    await expect(
      r.batch([{ sql: "DELETE FROM tasks" }, { sql: "DELETE FROM run_log" }]),
    ).rejects.toThrow(CrossStoreError);
  });

  it("the append-only triggers still refuse UPDATE and DELETE in their new homes", async () => {
    const s = await migratedStores();
    const triggers = async (d: SqlDriver) =>
      (
        await d.all<{ name: string }>(
          "SELECT name FROM sqlite_master WHERE type = 'trigger' ORDER BY name",
        )
      ).map((r) => r.name);
    expect(await triggers(s.facts)).toEqual(["claims_no_delete", "claims_no_update"]);
    expect(await triggers(s.core)).toEqual(
      [
        "allocation_events",
        "cost_events",
        // Departments plan PR 2 (0054): the department run log
        "dept_run_steps",
        "idea_thread",
        "opportunity_sales",
        "pool_events",
        "revenue_events",
        "ticket_events",
      ]
        .flatMap((t) => [`${t}_no_delete`, `${t}_no_update`])
        // Core build Phase 2 (0049): a new task must name its ticket (not an append-only trigger).
        .concat("tasks_need_ticket")
        .sort(),
    );
    // Word for word the triggers the single database had (their behaviour is tested in the storage
    // suite on SQLite and D1, now running on the split stores).
    const single = sqliteDriver(":memory:");
    await migrate(
      single,
      loadMigrations(migrationsDirFor("core")).filter((m) => m.name < "0026"),
    );
    const sqlOf = (d: SqlDriver) =>
      d.all<{ name: string; sql: string }>(
        "SELECT name, sql FROM sqlite_master WHERE type = 'trigger' ORDER BY name",
      );
    expect(
      [...(await sqlOf(s.core)), ...(await sqlOf(s.facts))]
        // Added after the split (0037): the sales ledger's own append-only triggers.
        // Added by the outbound overhaul (0042): the lead-burn ledger's event log.
        .filter(
          (t) =>
            !t.name.startsWith("opportunity_sales_") &&
            !t.name.startsWith("allocation_events_") &&
            // Added by the core build Phase 1 (0048): the ticket event log.
            !t.name.startsWith("ticket_events_") &&
            // Added by the departments plan PR 2 (0054): the department run log.
            !t.name.startsWith("dept_run_steps_") &&
            // Added by the core build Phase 2 (0049): every new task names a ticket.
            t.name !== "tasks_need_ticket",
        )
        .map((t) =>
          // Changed by facts 0011 (Archie, 2026-12-22, erasure): claims_no_update gains one WHEN clause that
          // lets erasure's redaction of a non-Companies House claim through. Its body is unchanged, and the
          // clause is pinned here; its behaviour is tested in packages/infra/src/__tests__/erasure.test.ts.
          t.name === "claims_no_update" ? { ...t, sql: t.sql.replace(ERASURE_WHEN, "\n") } : t,
        )
        .sort((a, b) => a.name.localeCompare(b.name)),
    ).toEqual(await sqlOf(single));
  });

  it("the only change to claims_no_update is erasure's clause, and it excludes Companies House", async () => {
    const s = await migratedStores();
    const [t] = await s.facts.all<{ sql: string }>(
      "SELECT sql FROM sqlite_master WHERE type = 'trigger' AND name = 'claims_no_update'",
    );
    expect(t?.sql).toContain(ERASURE_WHEN.trim());
    expect(t?.sql).toContain("OLD.source NOT LIKE 'companies_house%'");
    expect(t?.sql).toContain("SELECT RAISE(ABORT, 'claims are append-only');");
  });

  it("the split migration runs up, down and up again, back to exactly the same schema", async () => {
    const n = "0026_split.sql";
    const all = loadMigrations(migrationsDirFor("core")).filter((m) => m.name <= n);
    const before = sqliteDriver(":memory:");
    await migrate(
      before,
      all.filter((m) => m.name < n),
    );
    const db = sqliteDriver(":memory:");
    await migrate(db, all);
    const snap = async (d: SqlDriver) =>
      d.all(
        "SELECT type, name, tbl_name, sql FROM sqlite_master WHERE name <> 'sqlite_sequence' ORDER BY type, name",
      );
    const up = await snap(db);
    await rollback(
      db,
      all.find((m) => m.name === n) as never,
      loadDownMigrations().get(n) as string,
    );
    expect(await snap(db)).toEqual(await snap(before));
    expect(await migrate(db, all)).toEqual([n]);
    expect(await snap(db)).toEqual(up);
  });
});

describe("data layer migrations run up, down and up again", () => {
  it.each([
    ["core", "0027_bodies.sql"],
    ["telemetry", "0002_bodies.sql"],
    ["core", "0028_daily_rollups.sql"],
    ["core", "0029_indexes.sql"],
    ["core", "0030_effect_args.sql"],
    ["core", "0035_effect_untrusted.sql"],
    ["core", "0036_v4_phase3.sql"],
    ["core", "0037_v4_sales.sql"],
    ["core", "0038_offer_link_use.sql"],
    ["core", "0039_v4_phase5.sql"],
    ["facts", "0003_page_cuts.sql"],
    ["facts", "0002_indexes.sql"],
    ["telemetry", "0003_indexes.sql"],
    // v4 Phase 1
    ["core", "0032_v4_portfolio.sql"],
    ["facts", "0004_v4_vault.sql"],
    ["telemetry", "0004_v4_audit.sql"],
    ["facts", "0005_v4_lanes.sql"],
    ["core", "0033_v4_lanes.sql"],
    ["core", "0034_v4_breakers.sql"],
    // outbound overhaul Phase 1
    ["core", "0040_outbound_offers.sql"],
    ["core", "0041_outbound_cells.sql"],
    ["core", "0042_outbound_allocations.sql"],
    ["core", "0043_outbound_touches.sql"],
    ["core", "0044_outbound_customers.sql"],
    ["facts", "0007_outbound_facts.sql"],
    ["facts", "0008_outbound_cell_members.sql"],
    ["telemetry", "0006_outbound_audit.sql"],
    // outbound overhaul Phase 5
    ["core", "0045_outbound_send_rules.sql"],
    // decision D10 (2026-12-07): the touch's address basis and domain provenance
    ["core", "0046_outbound_address_basis.sql"],
    // Archie, 2026-12-09: End Phase 8 cancels in-flight mapping runs (status 'cancelled')
    ["core", "0047_outbound_run_cancelled.sql"],
    // core build Phase 1
    ["core", "0048_tickets.sql"],
    // core build Phase 2
    ["core", "0049_ticket_work.sql"],
    // core build Phase 3
    ["core", "0050_telegram.sql"],
    ["core", "0051_telegram_approvals.sql"],
    ["core", "0052_outbound_analytics.sql"],
    ["core", "0053_provider_campaigns.sql"],
    ["facts", "0009_outbound_us_contacts.sql"],
    // go-live (Archie, 2026-12-12): the treg Maps source row, not connected (data only, no schema change)
    ["facts", "0010_treg_source_row.sql"],
  ] as const)("%s %s", async (store, n) => {
    const all = loadMigrations(migrationsDirFor(store)).filter((m) => m.name <= n);
    const before = sqliteDriver(":memory:");
    await migrate(
      before,
      all.filter((m) => m.name !== n),
    );
    const db = sqliteDriver(":memory:");
    await migrate(db, all);
    const snap = (d: SqlDriver) =>
      d.all(
        "SELECT type, name, sql FROM sqlite_master WHERE name <> 'sqlite_sequence' ORDER BY type, name",
      );
    const up = await snap(db);
    await rollback(
      db,
      all.find((m) => m.name === n) as never,
      loadDownMigrations(migrationsDownDirFor(store)).get(n) as string,
    );
    expect(await snap(db)).toEqual(await snap(before));
    expect(await migrate(db, all)).toEqual([n]);
    expect(await snap(db)).toEqual(up);
  });
});

describe("the index audit (step 6) keeps every row", () => {
  it("WITHOUT ROWID rebuilds copy the rows across, and entity_ref matches the old LIKE", async () => {
    const facts = sqliteDriver(":memory:");
    const fm = loadMigrations(migrationsDirFor("facts"));
    await migrate(
      facts,
      fm.filter((m) => m.name < "0002"),
    );
    await facts.run(
      "INSERT INTO drift_metrics (day, source, field, volume, null_rate, match_rate) VALUES ('2026-11-26', 'ch', 'f', 3, 0, 1)",
    );
    await migrate(facts, fm);
    expect(await facts.all("SELECT day, volume FROM drift_metrics")).toEqual([
      { day: "2026-11-26", volume: 3 },
    ]);
    const tel = sqliteDriver(":memory:");
    const tm = loadMigrations(migrationsDirFor("telemetry"));
    await migrate(
      tel,
      tm.filter((m) => m.name < "0003"),
    );
    await tel.run("INSERT INTO trigger_stats (day, rule_id, seen) VALUES ('2026-11-26', 'r', 7)");
    await migrate(tel, tm);
    expect(await tel.all("SELECT seen FROM trigger_stats")).toEqual([{ seen: 7 }]);
    const core = sqliteDriver(":memory:");
    await migrate(core, loadMigrations(migrationsDirFor("core")));
    const refs = [
      "opportunity:o1:entity:01234567",
      "entity:01234567",
      "card:c:entity:7",
      "batch:b",
    ];
    // Core build Phase 2: every new task names a ticket.
    await core.run(
      "INSERT INTO tickets (ticket_id, type, title, summary, created_by, created_at, updated_at) VALUES ('tk', 'task', 't', 's', 'system', '2026-11-26', '2026-11-26')",
    );
    for (const [i, ref] of refs.entries())
      await core.run(
        "INSERT INTO tasks (task_id, idempotency_key, playbook, playbook_version, revenue_path, source_ref, lane, autonomy, status, budget_gbp, priority, created_at, updated_at, ticket_id) VALUES (?, ?, 'p', 1, 'r', ?, 'open', 'L0', 'queued', 1, 'normal', '2026-11-26', '2026-11-26', 'tk')",
        [`t${i}`, `k${i}`, ref],
      );
    for (const id of ["01234567", "7"])
      expect(
        await core.all("SELECT task_id FROM tasks WHERE entity_ref = ? ORDER BY task_id", [id]),
      ).toEqual(
        await core.all("SELECT task_id FROM tasks WHERE source_ref LIKE ? ORDER BY task_id", [
          `%:entity:${id}`,
        ]),
      );
  });
});

describe("splitting an existing local database", () => {
  it("copies every moved table's rows into its new file before the split drops them", async () => {
    const dir = mkdtempSync(join(tmpdir(), "ae-split-"));
    const path = join(dir, "dev.sqlite");
    // A database as it was before the split (migrations up to 0025), with real rows.
    const old = sqliteDriver(path);
    await migrate(
      old,
      loadMigrations(migrationsDirFor("core")).filter((m) => m.name < "0026"),
    );
    await old.run(
      "INSERT INTO runs (run_id, kind, started_at, status, config_versions) VALUES ('r1', 'ingest', '2026-11-01T00:00:00Z', 'succeeded', '{}')",
    );
    await old.run(
      "INSERT INTO tasks (task_id, idempotency_key, playbook, playbook_version, revenue_path, source_ref, lane, autonomy, status, budget_gbp, revenue_gbp, cost_gbp, priority, state, created_at, updated_at) VALUES ('11111111-1111-4111-8111-111111111111', 'k1', 'sme_outreach', 1, 'sme_outreach', 'entity:1', 'open', 'L0', 'queued', 1, 0, 0, 'normal', '{}', '2026-11-01T00:00:00Z', '2026-11-01T00:00:00Z')",
    );
    await old.run(
      "INSERT INTO run_log (task_id, step_id, role, model, tool_calls, output, tokens_in, tokens_out, cost_gbp, duration_ms, timestamp) VALUES ('11111111-1111-4111-8111-111111111111', 's', 'writer', null, '[]', 'null', 0, 0, 0, 1, '2026-11-01T00:00:00Z')",
    );
    await old.run(
      "INSERT INTO workflow_instances (id, workflow, playbook, params, status, dry_run, created_at, updated_at) VALUES ('w1', 'claim_fulfilment', 'claim_site', '{}', 'running', 1, '2026-11-01T00:00:00Z', '2026-11-01T00:00:00Z')",
    );
    await old.run(
      "INSERT INTO workflow_steps (instance_id, name, output, completed_at) VALUES ('w1', 'step one', 'null', '2026-11-01T00:00:00Z')",
    );
    await old.close();

    const s = await openSqliteStorage(path);
    expect((await s.runs.get("r1"))?.status).toBe("succeeded");
    expect(await s.runLog.forTask("11111111-1111-4111-8111-111111111111")).toHaveLength(1);
    expect(await s.workflows.step("w1", "step one")).toBeTruthy();
    expect((await s.health()).databases).toEqual({
      core: loadMigrations(migrationsDirFor("core")).length,
      facts: loadMigrations(migrationsDirFor("facts")).length,
      telemetry: loadMigrations(migrationsDirFor("telemetry")).length,
    });
    await s.close();
    const core = new Database(storePaths(path).core);
    const left = core
      .prepare("SELECT name FROM sqlite_master WHERE name IN ('runs', 'run_log', 'workflow_steps')")
      .all();
    core.close();
    expect(left).toEqual([]);
    // Opening again is a no-op (nothing copied twice).
    const again = await openSqliteStorage(path);
    expect(await again.runLog.forTask("11111111-1111-4111-8111-111111111111")).toHaveLength(1);
    await again.close();
  });
});

describe("migration 0047 (Archie, 2026-12-09: End Phase 8 cancels in-flight mapping runs)", () => {
  const seed = async (d: SqlDriver) => {
    await d.run(
      "INSERT INTO market_cells (cell_id, market, region_code, region_name, maps_category, updated_at) VALUES ('US:12057:plumber', 'US', '12057', 'Hillsborough', 'Plumber', '2026-12-09')",
    );
    await d.run(
      "INSERT INTO market_cell_runs (run_id, cell_id, provider_job_id, status, rows, with_email, max_cost_gbp, cost_gbp, started_at) VALUES ('r1', 'US:12057:plumber', 'job-1', 'polling', 40, 12, 1.5, 0.3, '2026-12-09T10:00:00Z')",
    );
  };
  const runs = (d: SqlDriver) =>
    d.all(
      "SELECT run_id, provider_job_id, status, rows, with_email, cost_gbp FROM market_cell_runs",
    );

  it("passes: the rebuild keeps every row as it was, and 'cancelled' is allowed afterwards", async () => {
    const all = loadMigrations(migrationsDirFor("core"));
    const db = sqliteDriver(":memory:");
    await migrate(
      db,
      all.filter((m) => m.name < "0047"),
    );
    await seed(db);
    const before = await runs(db);
    await migrate(db, all);
    expect(await runs(db)).toEqual(before);
    await db.run("UPDATE market_cell_runs SET status = 'cancelled' WHERE run_id = 'r1'");
    expect((await runs(db))[0]).toMatchObject({ status: "cancelled", rows: 40, cost_gbp: 0.3 });
  });

  it("fails: before 0047 the table refuses 'cancelled'; the down file turns cancelled runs into failed ones", async () => {
    const all = loadMigrations(migrationsDirFor("core"));
    const db = sqliteDriver(":memory:");
    await migrate(
      db,
      all.filter((m) => m.name < "0047"),
    );
    await seed(db);
    await expect(
      db.run("UPDATE market_cell_runs SET status = 'cancelled' WHERE run_id = 'r1'"),
    ).rejects.toThrow(/CHECK/);
    await migrate(db, all);
    await db.run("UPDATE market_cell_runs SET status = 'cancelled' WHERE run_id = 'r1'");
    const n = "0047_outbound_run_cancelled.sql";
    await rollback(
      db,
      all.find((m) => m.name === n) as never,
      loadDownMigrations(migrationsDownDirFor("core")).get(n) as string,
    );
    expect((await runs(db))[0]).toMatchObject({ status: "failed", rows: 40, cost_gbp: 0.3 });
  });
});

describe("migration facts 0010 (go-live, Archie 2026-12-12: the treg Maps source row)", () => {
  const all = () => loadMigrations(migrationsDirFor("facts"));
  const row = (d: SqlDriver) =>
    d.all<{ source_id: string; connected: number; connected_at: string | null; lane: string }>(
      "SELECT source_id, connected, connected_at, lane FROM sources WHERE source_id = 'treg_local_business'",
    );

  it("passes: a fresh database has the row, NOT connected, in the paid_own_use lane", async () => {
    const db = sqliteDriver(":memory:");
    await migrate(db, all());
    expect(await row(db)).toEqual([
      {
        source_id: "treg_local_business",
        connected: 0,
        connected_at: null,
        lane: "paid_own_use",
      },
    ]);
  });

  it("passes: a row a sync already wrote (even connected) is kept as it is; the down file removes it", async () => {
    const db = sqliteDriver(":memory:");
    const ms = all();
    await migrate(
      db,
      ms.filter((m) => m.name < "0010"),
    );
    await db.run(
      `INSERT INTO sources (source_id, name, market, kind, tier, lane, retention, cost_model, freshness_target_h, connected, connected_at, config_hash, updated_at)
       VALUES ('treg_local_business', 'x', 'UK', 'vendor', 4, 'paid_own_use', 'full', '{}', 720, 1, '2026-12-11', 'h', '2026-12-11')`,
    );
    await migrate(db, ms);
    expect((await row(db))[0]).toMatchObject({ connected: 1, connected_at: "2026-12-11" });
    const n = "0010_treg_source_row.sql";
    await rollback(
      db,
      ms.find((m) => m.name === n) as never,
      loadDownMigrations(migrationsDownDirFor("facts")).get(n) as string,
    );
    expect(await row(db)).toEqual([]);
  });
});
