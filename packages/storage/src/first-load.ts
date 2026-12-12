import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import Database from "better-sqlite3";
import type { SqlDriver, SqlValue } from "./driver.ts";
import { PLACEMENT } from "./placement.ts";

/**
 * First load of a gated local import into an EMPTY remote D1 database (prod:first-load,
 * brain/build-reports/v4-phase3-import-plan.md). First load only: it refuses a non-empty target,
 * except to resume its own interrupted load. The monthly refresh is a separate design.
 *
 * Node only (better-sqlite3 + files). Every remote call goes through `RemoteD1`, so tests use a local
 * D1 (Miniflare) and the laptop uses Wrangler. Nothing here can write to a database except
 * `applyFile` during `loadChunks`.
 */

/** One remote D1 database. */
export interface RemoteD1 {
  readonly name: string;
  /** A single SELECT (or WITH … SELECT). Implementations must refuse anything else (assertReadOnly). */
  select<T = Record<string, unknown>>(sql: string, params?: SqlValue[]): Promise<T[]>;
  /** Applies a .sql file. D1 applies a file all or nothing (Cloudflare docs, checked 2026-12-02). */
  applyFile(path: string): Promise<{ rowsWritten: number | null }>;
}

export class ReadOnlyError extends Error {}

/** Refuses anything but one SELECT statement (WITH … SELECT allowed). */
export function assertReadOnly(sql: string): void {
  const s = sql
    .replace(/--[^\n]*/g, " ")
    .replace(/\/\*[\s\S]*?\*\//g, " ")
    .trim()
    .replace(/;\s*$/, "");
  const first = s.split(/\s+/)[0]?.toUpperCase();
  if (first !== "SELECT" && first !== "WITH")
    throw new ReadOnlyError(`read-only: refused "${first}"`);
  // One statement only, and no writing keyword anywhere outside string literals.
  const bare = s.replace(/'(?:[^']|'')*'/g, "''");
  if (bare.includes(";")) throw new ReadOnlyError("read-only: one statement only");
  if (
    /\b(INSERT|UPDATE|DELETE|REPLACE|DROP|ALTER|CREATE|ATTACH|DETACH|PRAGMA|VACUUM|REINDEX)\b/i.test(
      bare,
    )
  )
    throw new ReadOnlyError("read-only: a writing keyword is not allowed");
}

/** A SqlDriver over a remote database that can only read (for the M0 comparison, counts, checks). */
export function readOnlyDriver(remote: Pick<RemoteD1, "select">): SqlDriver {
  const refuse = async (): Promise<never> => {
    throw new ReadOnlyError("read-only connection: writes are refused");
  };
  return {
    all: async <T = Record<string, unknown>>(sql: string, params: SqlValue[] = []) => {
      assertReadOnly(sql);
      return remote.select<T>(sql, params);
    },
    run: refuse,
    batch: refuse,
  } as unknown as SqlDriver;
}

/**
 * Facts-store tables that are configuration, not company data: migrations seed them in every database
 * (go-live, Archie 2026-12-12: the `treg_local_business` source row), so a first load never carries
 * them and never finds them "not empty".
 */
export const NOT_LOADED = ["sources"];

/** Facts-store tables a first load may fill (placement.ts), in an order that respects foreign keys. */
export const FACTS_TABLES = Object.entries(PLACEMENT)
  .filter(([t, store]) => store === "facts" && !NOT_LOADED.includes(t))
  .map(([t]) => t);

export interface TableStat {
  table: string;
  rows: number;
  indexes: number;
  /** Rows written including one extra row per index per row (how Cloudflare bills index updates). */
  writes: number;
  /** Bytes on disk, table and its indexes (dbstat). */
  bytes: number;
}

const quote = (s: string) => `"${s.replace(/"/g, '""')}"`;

function stats(db: Database.Database, tables: string[]): TableStat[] {
  let sizes = new Map<string, number>();
  try {
    sizes = new Map(
      (
        db.prepare("SELECT name, SUM(pgsize) AS s FROM dbstat GROUP BY name").all() as {
          name: string;
          s: number;
        }[]
      ).map((r) => [r.name, r.s]),
    );
  } catch {
    // dbstat missing: sizes stay 0 and the caller falls back to the SQL text size
  }
  const out: TableStat[] = [];
  for (const t of tables) {
    const rows = Number(
      (db.prepare(`SELECT COUNT(*) AS n FROM ${quote(t)}`).get() as { n: number }).n,
    );
    const ix = (
      db.prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name = ?").all(t) as {
        name: string;
      }[]
    ).map((r) => r.name);
    out.push({
      table: t,
      rows,
      indexes: ix.length,
      writes: rows * (1 + ix.length),
      bytes: (sizes.get(t) ?? 0) + ix.reduce((a, i) => a + (sizes.get(i) ?? 0), 0),
    });
  }
  return out;
}

/** Tables present in the file, in foreign-key order (a table comes after the tables it references). */
function orderedTables(db: Database.Database, wanted: string[]): string[] {
  const present = new Set(
    (
      db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all() as { name: string }[]
    ).map((r) => r.name),
  );
  const tables = wanted.filter((t) => present.has(t));
  const deps = new Map(
    tables.map((t) => [
      t,
      new Set(
        (
          db.prepare(`SELECT "table" AS ref FROM pragma_foreign_key_list(?)`).all(t) as {
            ref: string;
          }[]
        )
          .map((r) => r.ref)
          .filter((r) => r !== t && tables.includes(r)),
      ),
    ]),
  );
  const out: string[] = [];
  const visit = (t: string, path: Set<string>) => {
    if (out.includes(t)) return;
    if (path.has(t)) throw new Error(`foreign-key cycle at ${t}`);
    path.add(t);
    for (const d of deps.get(t) ?? []) visit(d, path);
    path.delete(t);
    out.push(t);
  };
  for (const t of [...tables].sort()) visit(t, new Set());
  return out;
}

export interface LocalImport {
  /** Facts-store tables with rows, in load order. */
  tables: TableStat[];
  /** Rows in the local core and telemetry files other than migration bookkeeping (should be none). */
  otherStores: { store: string; table: string; rows: number }[];
}

/** Measures a local import: what a first load would write, and anything outside the facts store. */
export function inspectLocalImport(files: {
  facts: string;
  core?: string;
  telemetry?: string;
}): LocalImport {
  const facts = new Database(files.facts, { readonly: true });
  try {
    const order = orderedTables(facts, FACTS_TABLES);
    const tables = stats(facts, order).filter((t) => t.rows > 0);
    const otherStores: LocalImport["otherStores"] = [];
    for (const [store, file] of [
      ["core", files.core],
      ["telemetry", files.telemetry],
    ] as const) {
      if (!file || !existsSync(file)) continue;
      const db = new Database(file, { readonly: true });
      try {
        for (const { name } of db
          .prepare(
            "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' AND name NOT IN ('d1_migrations', '_cf_KV')",
          )
          .all() as { name: string }[]) {
          const rows = Number(
            (db.prepare(`SELECT COUNT(*) AS n FROM ${quote(name)}`).get() as { n: number }).n,
          );
          if (rows > 0) otherStores.push({ store, table: name, rows });
        }
      } finally {
        db.close();
      }
    }
    return { tables, otherStores };
  } finally {
    facts.close();
  }
}

export interface ChunkInfo {
  file: string;
  sha256: string;
  bytes: number;
  /** Rows of each table in this chunk. */
  rows: Record<string, number>;
}

export interface LoadManifest {
  version: 1;
  /** Hash of the chunk list: a resume must be the same load. */
  id: string;
  tables: TableStat[];
  chunks: ChunkInfo[];
  /** Expected row count of each table once every chunk is in. */
  totals: Record<string, number>;
}

/**
 * A value as a SQL literal on ONE line: newlines and carriage returns inside text become
 * `|| char(10) ||` / `|| char(13) ||`, so every statement in a chunk is exactly one line.
 */
const literal = (v: unknown): string => {
  if (v === null || v === undefined) return "NULL";
  if (typeof v === "number" || typeof v === "bigint") return String(v);
  if (Buffer.isBuffer(v)) return `X'${v.toString("hex")}'`;
  const parts = String(v).split(/(\r|\n)/);
  if (parts.length === 1) return `'${String(v).replace(/'/g, "''")}'`;
  return `(${parts
    .map((p) => (p === "\n" ? "char(10)" : p === "\r" ? "char(13)" : `'${p.replace(/'/g, "''")}'`))
    .join(" || ")})`;
};

/**
 * Writes the import as data-only .sql chunks (multi-row INSERTs, each statement under D1's 100 KB
 * statement limit, each file under `chunkBytes`), plus manifest.json. Deterministic: rows in rowid
 * order, tables in foreign-key order. Generated columns are left out (computed by the target).
 */
export function writeChunks(
  factsFile: string,
  outDir: string,
  o: { chunkBytes?: number; statementBytes?: number } = {},
): LoadManifest {
  const chunkBytes = o.chunkBytes ?? 250_000_000;
  const stmtMax = o.statementBytes ?? 90_000;
  mkdirSync(outDir, { recursive: true });
  const db = new Database(factsFile, { readonly: true });
  const chunks: ChunkInfo[] = [];
  let buf: string[] = [];
  let bufBytes = 0;
  let rows: Record<string, number> = {};
  const flushChunk = () => {
    if (!buf.length) return;
    const body = `${buf.join("\n")}\n`;
    const file = `chunk-${String(chunks.length + 1).padStart(4, "0")}.sql`;
    writeFileSync(join(outDir, file), body);
    chunks.push({
      file,
      sha256: createHash("sha256").update(body).digest("hex"),
      bytes: Buffer.byteLength(body),
      rows,
    });
    buf = [];
    bufBytes = 0;
    rows = {};
  };
  try {
    const tables = stats(db, orderedTables(db, FACTS_TABLES)).filter((t) => t.rows > 0);
    for (const t of tables) {
      const cols = (
        db
          .prepare(`SELECT name FROM pragma_table_xinfo(?) WHERE hidden NOT IN (2, 3)`)
          .all(t.table) as {
          name: string;
        }[]
      ).map((c) => c.name);
      const head = `INSERT INTO ${quote(t.table)} (${cols.map(quote).join(", ")}) VALUES `;
      let values: string[] = [];
      let size = head.length;
      const flushStmt = () => {
        if (!values.length) return;
        const stmt = `${head}${values.join(", ")};`;
        if (bufBytes + stmt.length > chunkBytes) flushChunk();
        buf.push(stmt);
        bufBytes += stmt.length + 1;
        rows[t.table] = (rows[t.table] ?? 0) + values.length;
        values = [];
        size = head.length;
      };
      // Deterministic order: the primary key (a WITHOUT ROWID table has no rowid), else rowid.
      const pk = (
        db
          .prepare("SELECT name FROM pragma_table_info(?) WHERE pk > 0 ORDER BY pk")
          .all(t.table) as {
          name: string;
        }[]
      ).map((c) => quote(c.name));
      const order = pk.length ? pk.join(", ") : "rowid";
      for (const r of db
        .prepare(`SELECT ${cols.map(quote).join(", ")} FROM ${quote(t.table)} ORDER BY ${order}`)
        .raw()
        .iterate() as Iterable<unknown[]>) {
        const v = `(${r.map(literal).join(", ")})`;
        if (head.length + v.length + 1 > stmtMax)
          throw new Error(
            `a row of ${t.table} is ${v.length} bytes, over D1's statement limit: it can't be loaded as one INSERT`,
          );
        if (size + v.length + 2 > stmtMax) flushStmt();
        values.push(v);
        size += v.length + 2;
      }
      flushStmt();
    }
    flushChunk();
    const totals = Object.fromEntries(tables.map((t) => [t.table, t.rows]));
    const manifest: LoadManifest = {
      version: 1,
      id: createHash("sha256")
        .update(chunks.map((c) => c.sha256).join(","))
        .digest("hex")
        .slice(0, 16),
      tables,
      chunks,
      totals,
    };
    writeFileSync(join(outDir, "manifest.json"), `${JSON.stringify(manifest, null, 2)}\n`);
    return manifest;
  } finally {
    db.close();
  }
}

/** Row counts of these tables in the target. */
export async function remoteCounts(
  target: Pick<RemoteD1, "select">,
  tables: string[],
): Promise<Record<string, number>> {
  const out: Record<string, number> = {};
  for (const t of tables) {
    const sql = `SELECT COUNT(*) AS n FROM ${quote(t)}`;
    assertReadOnly(sql);
    out[t] = Number((await target.select<{ n: number }>(sql))[0]?.n ?? 0);
  }
  return out;
}

/**
 * Tables a first load may find non-empty: append-only, with unique ids, that the live Worker can
 * write before the load (a scheduled run records a row in `runs`). Counts are checked against the
 * baseline taken when the load starts.
 */
export const MAY_BE_NON_EMPTY = ["runs"];

export interface LoadState {
  manifest_id: string;
  target: string;
  /** Each table's count when the load started (0 except MAY_BE_NON_EMPTY tables). */
  baseline: Record<string, number>;
  done: string[];
  rows_written: number;
  started_at: string;
  updated_at: string;
}

const readState = (path: string): LoadState | null =>
  existsSync(path) ? (JSON.parse(readFileSync(path, "utf8")) as LoadState) : null;

/** What the target's counts say about a chunk that isn't marked done. */
function chunkStatus(
  manifest: LoadManifest,
  index: number,
  counts: Record<string, number>,
  baseline: Record<string, number>,
): "not_applied" | "applied" | "partial" {
  const before: Record<string, number> = { ...baseline };
  for (const c of manifest.chunks.slice(0, index))
    for (const [t, n] of Object.entries(c.rows)) before[t] = (before[t] ?? 0) + n;
  const chunk = manifest.chunks[index] as ChunkInfo;
  const tables = Object.keys(manifest.totals);
  const isBefore = tables.every((t) => (counts[t] ?? 0) === (before[t] ?? 0));
  if (isBefore) return "not_applied";
  const isAfter = tables.every((t) => (counts[t] ?? 0) === (before[t] ?? 0) + (chunk.rows[t] ?? 0));
  return isAfter ? "applied" : "partial";
}

export class FirstLoadError extends Error {}

/**
 * Keys that let the production Worker write company data on its own while the load runs: CH_API_KEY
 * (poll_fallback, reverify and the x402 premium check re-fetch companies) and CH_STREAM_KEY (the change
 * feed). Pausing the queue doesn't stop those jobs (docs/backlog.md), so the load refuses while either
 * is set: at the start, and again before every chunk.
 */
export const KEYS_MUST_BE_UNSET = ["CH_API_KEY", "CH_STREAM_KEY"] as const;

/**
 * The first-load lock (go-live, Archie 2026-12-12): a `controls` row in the core database, written when
 * a production load starts and cleared only once it is verified. While it exists, mapping refuses to
 * run, whatever the switches say (`firstLoadInProgress` in @ae/infra reads it). A load that stops
 * part-way keeps the lock: it isn't over until a rerun finishes and verifies it.
 */
export const FIRST_LOAD_LOCK = "first_load:in_progress";
/** The switches a load needs ON (the same keys as @ae/infra's K.global and K.playbook). */
export const LOAD_SWITCHES = { global: "kill:global", market_map: "kill:playbook:market_map" };

/**
 * Why a load must not go on because of the kill switches (null = both ON). The global switch and
 * market_map's own switch must both be ON, so nothing can map into the companies database while it
 * fills. A missing global row means the configured default (`kill_switch_default_on`); a missing
 * market_map row means off. Fails closed when it can't read them.
 */
export async function switchesRefusal(
  core: Pick<RemoteD1, "select">,
  o: { globalDefaultOn: boolean },
): Promise<string | null> {
  let rows: { key: string; value: string }[];
  try {
    rows = await core.select<{ key: string; value: string }>(
      "SELECT key, value FROM controls WHERE key IN (?, ?)",
      [LOAD_SWITCHES.global, LOAD_SWITCHES.market_map],
    );
  } catch (e) {
    return `couldn't check production's kill switches (${(e as Error).message})`;
  }
  const on = (key: string, dflt: boolean) => {
    const r = rows.find((x) => x.key === key);
    return r ? r.value === "true" : dflt;
  };
  const off: string[] = [];
  if (!on(LOAD_SWITCHES.global, o.globalDefaultOn)) off.push("the global switch");
  if (!on(LOAD_SWITCHES.market_map, false)) off.push("market_map's own switch");
  return off.length
    ? `${off.join(" and ")} ${off.length > 1 ? "are" : "is"} off: both must be ON during a first load (Controls → Stop all sending, and Stop on market_map), then run this again`
    : null;
}

/** The SQL that writes the lock (INSERT OR REPLACE, so a resumed load rewrites the same row). */
export function lockSql(loadId: string, at: string): string {
  const v = JSON.stringify({ load_id: loadId, started_at: at }).replace(/'/g, "''");
  return `INSERT OR REPLACE INTO controls (key, value, updated_at, updated_by) VALUES ('${FIRST_LOAD_LOCK}', '${v}', '${at}', 'prod:first-load');`;
}

/** The SQL that clears the lock (after the load is verified). */
export function unlockSql(): string {
  return `DELETE FROM controls WHERE key = '${FIRST_LOAD_LOCK}';`;
}

/** Writes one statement as a file in `dir` and applies it to the core database. */
async function applyOne(core: Pick<RemoteD1, "applyFile">, dir: string, name: string, sql: string) {
  const path = join(dir, name);
  writeFileSync(path, `${sql}\n`);
  await core.applyFile(path);
}

/** Takes the lock in production's core database (before the first chunk). */
export async function takeLoadLock(
  core: Pick<RemoteD1, "applyFile">,
  dir: string,
  loadId: string,
  at = new Date().toISOString(),
): Promise<void> {
  await applyOne(core, dir, "lock.sql", lockSql(loadId, at));
}

/** Clears the lock (only once every count is verified). */
export async function releaseLoadLock(core: Pick<RemoteD1, "applyFile">, dir: string) {
  await applyOne(core, dir, "unlock.sql", unlockSql());
}

/** Names (never values) of the keys the production Worker can read. */
export type KeyProbe = () => Promise<string[]>;

/** Why the keys stop a load, or null. Fails closed: a probe that can't answer is a refusal. */
export async function keysRefusal(probe: KeyProbe): Promise<string | null> {
  let names: string[];
  try {
    names = await probe();
  } catch (e) {
    return `couldn't check production's keys (${(e as Error).message}); not loading without that check`;
  }
  const set = KEYS_MUST_BE_UNSET.filter((k) => names.includes(k));
  if (!set.length) return null;
  return `${set.join(" and ")} ${set.length > 1 ? "are" : "is"} set in production, so the Worker could write company data during the load: remove ${set.length > 1 ? "them" : "it"} until the load is verified`;
}

/**
 * Loads every chunk not yet done, recording progress in `statePath` after each one. Resumable: a
 * chunk that isn't marked done is checked against the target's counts first: not applied → apply;
 * applied (the process died after D1 finished) → mark done, never apply twice; anything else →
 * stop. Retries a failed chunk (D1 rolled it back) up to `retries` times.
 */
export async function loadChunks(
  target: RemoteD1,
  dir: string,
  manifest: LoadManifest,
  statePath: string,
  o: {
    retries?: number;
    log?: (m: string) => void;
    wait?: (ms: number) => Promise<void>;
    /** Asked before every chunk (and every retry): a reason stops the load, resumably. */
    beforeChunk?: () => Promise<string | null>;
  } = {},
): Promise<LoadState> {
  const log = o.log ?? (() => {});
  const wait = o.wait ?? ((ms: number) => new Promise((r) => setTimeout(r, ms)));
  const now = () => new Date().toISOString();
  let state = readState(statePath);
  if (state && (state.manifest_id !== manifest.id || state.target !== target.name))
    throw new FirstLoadError(
      `${statePath} belongs to another load (${state.manifest_id} into ${state.target}); move it aside to start a new one`,
    );
  state ??= {
    manifest_id: manifest.id,
    target: target.name,
    baseline: await remoteCounts(target, Object.keys(manifest.totals)),
    done: [],
    rows_written: 0,
    started_at: now(),
    updated_at: now(),
  };
  const save = () => {
    state = { ...(state as LoadState), updated_at: now() };
    writeFileSync(statePath, `${JSON.stringify(state, null, 2)}\n`);
  };
  save();
  const tables = Object.keys(manifest.totals);
  for (const [i, chunk] of manifest.chunks.entries()) {
    if (state.done.includes(chunk.file)) continue;
    const body = readFileSync(join(dir, chunk.file));
    if (createHash("sha256").update(body).digest("hex") !== chunk.sha256)
      throw new FirstLoadError(`${chunk.file} changed since it was written; re-export`);
    const status = chunkStatus(manifest, i, await remoteCounts(target, tables), state.baseline);
    if (status === "partial")
      throw new FirstLoadError(
        `the target's counts match neither before nor after ${chunk.file}; stop and check (D1 applies a file all or nothing, so this needs a person)`,
      );
    if (status === "applied") {
      log(`${chunk.file}: already in the target (the last run stopped after D1 finished it)`);
    } else {
      for (let attempt = 0; ; attempt++) {
        const stop = o.beforeChunk ? await o.beforeChunk() : null;
        if (stop)
          throw new FirstLoadError(
            `stopped before ${chunk.file} (${state.done.length}/${manifest.chunks.length} done): ${stop}. Run the same command again once that's fixed; it resumes here`,
          );
        try {
          const r = await target.applyFile(join(dir, chunk.file));
          state.rows_written += r.rowsWritten ?? 0;
          break;
        } catch (e) {
          // A failed file is rolled back by D1; check that before retrying.
          const again = chunkStatus(
            manifest,
            i,
            await remoteCounts(target, tables),
            (state as LoadState).baseline,
          );
          if (again === "applied") break;
          if (again === "partial" || attempt >= (o.retries ?? 5))
            throw new FirstLoadError(
              `${chunk.file} failed${again === "partial" ? " and left the target partly loaded" : ""}: ${(e as Error).message}`,
            );
          log(`${chunk.file}: failed (${(e as Error).message}); retrying`);
          await wait(Math.min(60_000, 2_000 * 2 ** attempt));
        }
      }
    }
    state.done.push(chunk.file);
    save();
    log(`${chunk.file}: done (${state.done.length}/${manifest.chunks.length})`);
  }
  return state;
}

/** Tables whose target count differs from the manifest (empty = the load is complete and exact). */
export async function verifyLoad(
  target: Pick<RemoteD1, "select">,
  manifest: LoadManifest,
  baseline: Record<string, number> = {},
): Promise<{ table: string; expected: number; got: number }[]> {
  const counts = await remoteCounts(target, Object.keys(manifest.totals));
  return Object.entries(manifest.totals)
    .map(([t, n]) => ({ table: t, expected: (baseline[t] ?? 0) + n, got: counts[t] ?? 0 }))
    .filter((x) => x.got !== x.expected);
}

/**
 * Why a first load into this target must not start (empty = go). First load only: the target's
 * migrations must be current, the queue paused, the global and market_map switches ON, CH_API_KEY and
 * CH_STREAM_KEY unset in production, and every table it fills empty (unless this is the same load
 * resuming).
 */
export async function firstLoadRefusals(o: {
  facts: Pick<RemoteD1, "select">;
  core: Pick<RemoteD1, "select">;
  localFactsMigrations: string[];
  manifest: LoadManifest;
  resuming: boolean;
  keys: KeyProbe;
  /** `kill_switch_default_on` from infra.json: what a missing global switch row means. */
  globalDefaultOn?: boolean;
}): Promise<string[]> {
  const out: string[] = [];
  const keys = await keysRefusal(o.keys);
  if (keys) out.push(keys);
  const switches = await switchesRefusal(o.core, { globalDefaultOn: o.globalDefaultOn ?? false });
  if (switches) out.push(switches);
  const applied = new Set(
    (await o.facts.select<{ name: string }>("SELECT name FROM d1_migrations")).map((r) => r.name),
  );
  const missing = o.localFactsMigrations.filter((m) => !applied.has(m));
  if (missing.length)
    out.push(
      `the target is behind this checkout's migrations (${missing.join(", ")}): deploy main first`,
    );
  const paused = (
    await o.core.select<{ value: string }>("SELECT value FROM controls WHERE key = ?", [
      "queue:paused",
    ])
  )[0];
  if (paused?.value !== "true")
    out.push("the queue isn't paused: Engine sheet → Pause queue, then run this again");
  if (!o.resuming) {
    const counts = await remoteCounts(o.facts, Object.keys(o.manifest.totals));
    const nonEmpty = Object.entries(counts).filter(
      ([t, n]) => n > 0 && !MAY_BE_NON_EMPTY.includes(t),
    );
    if (nonEmpty.length)
      out.push(
        `the target isn't empty (${nonEmpty.map(([t, n]) => `${t} ${n}`).join(", ")}): this command only does a first load`,
      );
  }
  return out;
}
