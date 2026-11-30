import { existsSync, mkdirSync } from "node:fs";
import { dirname, join } from "node:path";
import Database from "better-sqlite3";
import { type BlobStore, memoryBlobStore } from "./blobs.ts";
import { fsBlobStore } from "./blobs-fs.ts";
import type { SqlDriver, SqlStatement, SqlValue } from "./driver.ts";
import { LOCAL_RUNTIME_SCHEMA } from "./local-runtime.ts";
import { migrate } from "./migrate.ts";
import { loadMigrations, migrationsDirFor } from "./migrations-fs.ts";
import { MOVED_OUT_OF_CORE, PLACEMENT, routedDriver } from "./placement.ts";
import { SqlStorage } from "./sql-storage.ts";

/** Node only. Local SQLite file (or ":memory:" for tests). */
export function sqliteDriver(path: string): SqlDriver {
  if (path !== ":memory:") mkdirSync(dirname(path), { recursive: true });
  const db = new Database(path);
  db.pragma("journal_mode = WAL");
  db.pragma("foreign_keys = ON");
  return {
    dialect: "sqlite",
    async all<T>(sql: string, params: SqlValue[] = []) {
      return db.prepare(sql).all(...params) as T[];
    },
    async run(sql: string, params: SqlValue[] = []) {
      const r = db.prepare(sql).run(...params);
      return { changes: r.changes };
    },
    async batch(statements: SqlStatement[]) {
      const tx = db.transaction((stmts: SqlStatement[]) => {
        for (const s of stmts) db.prepare(s.sql).run(...(s.params ?? []));
      });
      tx(statements);
    },
    async close() {
      db.close();
    },
  };
}

/**
 * The local files for one database path (data layer plan, step 2): `dev.sqlite` is core, beside it
 * `dev-facts.sqlite`, `dev-telemetry.sqlite` and the local-only `dev-runtime.sqlite`. ":memory:" → all
 * in memory.
 */
export function storePaths(path: string) {
  if (path === ":memory:")
    return { core: path, facts: path, telemetry: path, local: path } as const;
  const base = path.replace(/\.sqlite$/, "");
  return {
    core: path,
    facts: `${base}-facts.sqlite`,
    telemetry: `${base}-telemetry.sqlite`,
    local: `${base}-runtime.sqlite`,
  } as const;
}

const SPLIT = "0026_split.sql";

/**
 * Before the split migration drops the moved tables from an existing local database, copy their rows
 * into their new files, so nothing ingested locally (Companies House facts, the run log) is lost.
 * Graph run state (graph_node_runs, graph_state_values) isn't copied: it moved to the run store in step 1.
 */
async function copyMovedTables(paths: ReturnType<typeof storePaths>) {
  if (paths.core === ":memory:" || !existsSync(paths.core)) return;
  const db = new Database(paths.core);
  try {
    const has = (t: string) =>
      !!db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(t);
    if (!has("d1_migrations") || !has("claims")) return;
    if (db.prepare("SELECT 1 FROM d1_migrations WHERE name = ?").get(SPLIT)) return;
    for (const store of ["facts", "telemetry"] as const) {
      const d = sqliteDriver(paths[store]);
      await migrate(d, loadMigrations(migrationsDirFor(store)));
      await d.close();
    }
    const local = sqliteDriver(paths.local);
    await local.batch(LOCAL_RUNTIME_SCHEMA.map((sql) => ({ sql })));
    await local.close();
    for (const store of ["facts", "telemetry", "local"] as const)
      db.prepare(`ATTACH DATABASE ? AS ${store}`).run(paths[store]);
    db.transaction(() => {
      for (const t of MOVED_OUT_OF_CORE) {
        if (!has(t)) continue;
        const to = PLACEMENT[t] as "facts" | "telemetry" | "local";
        // By column name: the new file may already have later columns (they keep their defaults).
        const cols = (db.prepare(`PRAGMA main.table_info(${t})`).all() as { name: string }[])
          .map((c) => `"${c.name}"`)
          .join(", ");
        db.prepare(`DELETE FROM ${to}.${t}`).run();
        db.prepare(`INSERT INTO ${to}.${t} (${cols}) SELECT ${cols} FROM main.${t}`).run();
      }
    })();
  } finally {
    db.close();
  }
}

/**
 * Open (and migrate) a SQLite-backed Storage: the three databases plus the local runtime file. Large
 * bodies go to `blobs/` beside the file (in memory for ":memory:"), as they go to R2 on Cloudflare.
 */
export async function openSqliteStorage(
  path: string,
  o: { blobs?: BlobStore } = {},
): Promise<SqlStorage> {
  const paths = storePaths(path);
  await copyMovedTables(paths);
  const core = sqliteDriver(paths.core);
  const facts = sqliteDriver(paths.facts);
  const telemetry = sqliteDriver(paths.telemetry);
  const local = sqliteDriver(paths.local);
  await migrate(facts, loadMigrations(migrationsDirFor("facts")));
  await migrate(telemetry, loadMigrations(migrationsDirFor("telemetry")));
  await migrate(core, loadMigrations(migrationsDirFor("core")));
  await local.batch(LOCAL_RUNTIME_SCHEMA.map((sql) => ({ sql })));
  const blobs =
    o.blobs ??
    (path === ":memory:" ? memoryBlobStore() : fsBlobStore(join(dirname(path), "blobs")));
  return new SqlStorage(routedDriver({ core, facts, telemetry, local }), blobs);
}

/**
 * Load a D1 export (`wrangler d1 export <db> --remote --output=<file>`) into a fresh local SQLite file,
 * for rehearsing migrations on a copy of production. Refuses to overwrite an existing file. The D1-internal
 * `_cf_KV` table is dropped if the dump contains it (Cloudflare's import/export guidance).
 */
export function loadSqlDump(
  file: string,
  sql: string,
): { tables: number; foreign_key_violations: number } {
  if (file === ":memory:" || existsSync(file))
    throw new Error(`loadSqlDump writes a new file only; ${file} already exists`);
  const db = new Database(file);
  try {
    // A dump lists tables in any order, so rows can arrive before the table they point to. Load with
    // foreign-key checks off (as D1's import defers them), then run SQLite's own check on the result.
    db.pragma("foreign_keys = OFF");
    db.exec(sql.replace(/CREATE TABLE\s+_cf_KV\s*\([^;]*\)\s*(WITHOUT ROWID)?\s*;/gi, ""));
    const n = db.prepare("SELECT COUNT(*) AS n FROM sqlite_master WHERE type = 'table'").get() as {
      n: number;
    };
    const violations = db.prepare("PRAGMA foreign_key_check").all().length;
    return { tables: n.n, foreign_key_violations: violations };
  } finally {
    db.close();
  }
}

/** A plain SQL dump of a local SQLite file (schema + rows), in the shape a D1 export has. Tests only. */
export function dumpSqlite(file: string): string {
  const db = new Database(file, { readonly: true });
  try {
    const objs = db
      .prepare(
        "SELECT type, name, sql FROM sqlite_master WHERE sql IS NOT NULL AND name NOT LIKE 'sqlite_%' ORDER BY CASE type WHEN 'table' THEN 0 ELSE 1 END, name",
      )
      .all() as { type: string; name: string; sql: string }[];
    const out = ["PRAGMA defer_foreign_keys=TRUE;"];
    for (const o of objs.filter((x) => x.type === "table")) {
      out.push(`${o.sql};`);
      // Generated columns are computed, never stored or inserted (sqlite3 .dump leaves them out too).
      const stored = (
        db
          .prepare(`SELECT name FROM pragma_table_xinfo('${o.name}') WHERE hidden NOT IN (2, 3)`)
          .all() as {
          name: string;
        }[]
      ).map((c) => `"${c.name}"`);
      for (const r of db.prepare(`SELECT ${stored.join(", ")} FROM "${o.name}"`).all() as Record<
        string,
        unknown
      >[]) {
        const cols = Object.keys(r);
        const vals = cols.map((c) => {
          const v = r[c];
          if (v === null || v === undefined) return "NULL";
          if (typeof v === "number" || typeof v === "bigint") return String(v);
          return `'${String(v).replace(/'/g, "''")}'`;
        });
        out.push(
          `INSERT INTO "${o.name}" (${cols.map((c) => `"${c}"`).join(",")}) VALUES(${vals.join(",")});`,
        );
      }
    }
    for (const o of objs.filter((x) => x.type !== "table")) out.push(`${o.sql};`);
    return `${out.join("\n")}\n`;
  } finally {
    db.close();
  }
}
