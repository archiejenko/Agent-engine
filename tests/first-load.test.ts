/**
 * prod:first-load on fixtures (brain/build-reports/v4-phase3-import-plan.md). A local D1 (Miniflare,
 * Cloudflare's own D1 code) stands in for production. A file is applied as one D1 batch, which is all
 * or nothing like `wrangler d1 execute --file`.
 */
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildSyntheticWorld, fakeModel } from "@ae/agent-runner";
import { type D1Like as D1Like2, d1Driver, migrate, SqlStorage } from "@ae/storage";
import { httpReadOnlyD1, inlineParams, wranglerSecretNames } from "@ae/storage/d1-remote";
import {
  assertReadOnly,
  FIRST_LOAD_LOCK,
  FirstLoadError,
  firstLoadRefusals,
  inspectLocalImport,
  keysRefusal,
  type LoadManifest,
  loadChunks,
  NOT_LOADED,
  ReadOnlyError,
  type RemoteD1,
  readOnlyDriver,
  releaseLoadLock,
  switchesRefusal,
  takeLoadLock,
  verifyLoad,
  writeChunks,
} from "@ae/storage/first-load";
import { loadMigrations, migrationsDirFor } from "@ae/storage/migrations-fs";
import { openSqliteStorage, storePaths } from "@ae/storage/sqlite";
import { compareWithM0 } from "@ae/verification";
import { Miniflare } from "miniflare";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { useFixedClock } from "./fixed-clock.ts";

useFixedClock();

interface D1Like {
  prepare(sql: string): {
    bind(...v: unknown[]): { all(): Promise<{ results: unknown[] }> };
    all(): Promise<{ results: unknown[] }>;
  };
  batch(s: unknown[]): Promise<unknown>;
}

let mf: Miniflare;
let work: string;
let dbPath: string;
let manifest: LoadManifest;
let chunkDir: string;
/** Production with neither Companies House key set. */
const noKeys = async () => ["X402_PAY_TO", "STRIPE_SECRET_KEY"];

/** A Miniflare D1 as a RemoteD1; `failNext` makes the next applyFile throw before touching anything. */
function target(
  db: D1Like,
  name: string,
  o: { failNext?: number } = {},
): RemoteD1 & { applied: string[] } {
  let fail = o.failNext ?? 0;
  const applied: string[] = [];
  return {
    name,
    applied,
    async select<T>(sql: string, params: unknown[] = []) {
      assertReadOnly(sql);
      const st = db.prepare(sql);
      return ((params.length ? st.bind(...params) : st).all() as Promise<{ results: T[] }>).then(
        (r) => r.results,
      );
    },
    async applyFile(path: string) {
      if (fail > 0) {
        fail--;
        throw new Error("network dropped (laptop slept)");
      }
      const lines = readFileSync(path, "utf8")
        .split("\n")
        .filter((l) => l.trim());
      await db.batch(lines.map((l) => db.prepare(l)));
      applied.push(path);
      return { rowsWritten: null };
    },
  };
}

async function freshTarget(binding: string) {
  const d1 = await mf.getD1Database(binding);
  // The same migrations, through the same bookkeeping (d1_migrations) as production.
  await migrate(d1Driver(d1 as unknown as D1Like2), loadMigrations(migrationsDirFor("facts")));
  return d1 as unknown as D1Like;
}

/**
 * Production's core database: the queue as given, and (go-live, Archie 2026-12-12) the global and
 * market_map switches ON unless a test says otherwise. A switch given as null has no row at all.
 */
async function coreWithQueue(
  paused: boolean,
  sw: { global?: boolean | null; market_map?: boolean | null } = {},
) {
  const db = (await mf.getD1Database("CORE")) as unknown as D1Like;
  const row = (key: string, v: boolean | null) =>
    v === null
      ? db.prepare("DELETE FROM controls WHERE key = ?").bind(key)
      : db
          .prepare("INSERT OR REPLACE INTO controls VALUES (?, ?, '2026-12-02', 'test')")
          .bind(key, v ? "true" : "false");
  await db.batch([
    db.prepare(
      "CREATE TABLE IF NOT EXISTS controls (key TEXT PRIMARY KEY, value TEXT NOT NULL, updated_at TEXT NOT NULL, updated_by TEXT NOT NULL)",
    ),
    row("queue:paused", paused),
    row("kill:global", sw.global === undefined ? true : sw.global),
    row("kill:playbook:market_map", sw.market_map === undefined ? true : sw.market_map),
  ] as unknown[]);
  return target(db, "core");
}

beforeAll(async () => {
  work = mkdtempSync(join(tmpdir(), "first-load-"));
  dbPath = join(work, "local.sqlite");
  const local = await openSqliteStorage(dbPath);
  await buildSyntheticWorld(local, fakeModel(), { count: 400, seed: 5, allocate: false });
  await local.close();
  chunkDir = join(work, "chunks");
  // Small chunks, so the load really is several files.
  manifest = writeChunks(storePaths(dbPath).facts, chunkDir, { chunkBytes: 1_500_000 });
  mf = new Miniflare({
    modules: true,
    script: "export default { fetch() { return new Response('ok'); } }",
    d1Databases: ["T1", "T2", "T3", "T4", "T5", "T6", "T7", "T8", "T9", "CORE"],
  });
}, 240_000);

afterAll(async () => {
  await mf?.dispose();
  rmSync(work, { recursive: true, force: true });
});

describe("the local import", () => {
  it("is measured table by table, with index writes counted; rows outside the facts store are listed", () => {
    const local = inspectLocalImport(storePaths(dbPath));
    // This fixture's builder records fake-model costs in core (a Phase 1 import doesn't); the loader
    // lists them and refuses, rather than silently leaving them behind.
    expect(local.otherStores.map((o) => `${o.store}.${o.table}`)).toEqual([
      "core.cost_events",
      "core.daily_rollups",
    ]);
    const claims = local.tables.find((t) => t.table === "claims");
    expect(claims?.rows).toBeGreaterThan(1000);
    expect(claims?.writes).toBe((claims?.rows ?? 0) * (1 + (claims?.indexes ?? 0)));
    expect(local.tables.every((t) => t.bytes > 0)).toBe(true);
  });

  it("is written as one-line statements under D1's 100 KB limit, in several chunks", () => {
    expect(manifest.chunks.length).toBeGreaterThan(1);
    for (const c of manifest.chunks)
      for (const line of readFileSync(join(chunkDir, c.file), "utf8").split("\n").filter(Boolean)) {
        expect(line.length).toBeLessThan(100_000);
        expect(line.startsWith("INSERT INTO ")).toBe(true);
      }
    // Same import, same chunks (a re-run resumes rather than starting over).
    const again = writeChunks(storePaths(dbPath).facts, join(work, "again"), {
      chunkBytes: 1_500_000,
    });
    expect(again.id).toBe(manifest.id);
  });
});

describe("loading into an empty target", () => {
  it("loads every chunk, counts match exactly, and the M0 comparison runs read-only", async () => {
    const db = await freshTarget("T1");
    const t = target(db, "rehearsal");
    await loadChunks(t, chunkDir, manifest, join(work, "state-t1.json"), { wait: async () => {} });
    expect(t.applied).toHaveLength(manifest.chunks.length);
    expect(await verifyLoad(t, manifest)).toEqual([]);
    const c = await compareWithM0(new SqlStorage(readOnlyDriver(t)));
    expect(c.companies).toBe(manifest.totals.entities);
    expect(c.by_reason.other).toBe(0);
    expect(c.place_changed).toBe(0);
    // Sector and place came across with the rows: nothing for a backfill to do.
    const unset = await t.select<{ n: number }>(
      "SELECT COUNT(*) AS n FROM businesses WHERE sector IS NULL OR sector_map_version < 2",
    );
    expect(unset[0]?.n).toBe(0);
  }, 120_000);

  it("resumes after the laptop slept: done chunks are skipped, a chunk D1 finished isn't applied twice", async () => {
    const db = await freshTarget("T2");
    const statePath = join(work, "state-t2.json");
    // First run: stops after two chunks (simulated by loading two, then a hard stop).
    const first = target(db, "rehearsal", {});
    const twoChunks = { ...manifest, chunks: manifest.chunks.slice(0, 2) };
    await loadChunks(first, chunkDir, { ...twoChunks, id: manifest.id }, statePath, {
      wait: async () => {},
    });
    // The third chunk reached D1, but the process died before recording it.
    await first.applyFile(join(chunkDir, manifest.chunks[2]?.file as string));
    const second = target(db, "rehearsal");
    const logs: string[] = [];
    await loadChunks(second, chunkDir, manifest, statePath, {
      wait: async () => {},
      log: (m) => logs.push(m),
    });
    expect(second.applied).toHaveLength(manifest.chunks.length - 3);
    expect(logs.some((l) => l.includes("already in the target"))).toBe(true);
    expect(await verifyLoad(second, manifest)).toEqual([]);
  }, 120_000);

  it("retries a chunk that failed (D1 rolled it back) and finishes", async () => {
    const db = await freshTarget("T3");
    const t = target(db, "rehearsal", { failNext: 2 });
    await loadChunks(t, chunkDir, manifest, join(work, "state-t3.json"), { wait: async () => {} });
    expect(await verifyLoad(t, manifest)).toEqual([]);
  }, 120_000);

  it("stops when the target is partly loaded in a way it can't explain", async () => {
    const db = await freshTarget("T4");
    const t = target(db, "rehearsal");
    // Half of chunk 1's first statement's table, by hand: counts match neither before nor after.
    const firstLine = readFileSync(
      join(chunkDir, manifest.chunks[0]?.file as string),
      "utf8",
    ).split("\n")[0] as string;
    await db.batch([db.prepare(firstLine)] as unknown[]);
    await expect(
      loadChunks(t, chunkDir, manifest, join(work, "state-t4.json"), { wait: async () => {} }),
    ).rejects.toThrow(FirstLoadError);
  }, 120_000);

  it("accepts runs the live Worker already wrote, and checks counts against the starting baseline", async () => {
    const db = await freshTarget("T6");
    const t = target(db, "prod");
    await db.batch([
      db.prepare(
        "INSERT INTO runs (run_id, kind, started_at, status, config_versions) VALUES ('worker-run-1', 'tick', '2026-12-02T00:00:00Z', 'succeeded', '{}')",
      ),
    ] as unknown[]);
    const paused = await coreWithQueue(true);
    const migrations = readdirSync(migrationsDirFor("facts")).filter((f) => f.endsWith(".sql"));
    expect(
      await firstLoadRefusals({
        facts: t,
        core: paused,
        localFactsMigrations: migrations,
        manifest,
        resuming: false,
        keys: noKeys,
      }),
    ).toEqual([]);
    const state = await loadChunks(t, chunkDir, manifest, join(work, "state-t6.json"), {
      wait: async () => {},
    });
    expect(state.baseline.runs).toBe(1);
    expect(await verifyLoad(t, manifest, state.baseline)).toEqual([]);
    expect((await verifyLoad(t, manifest)).map((d) => d.table)).toEqual(["runs"]);
  }, 120_000);

  it("refuses another load's progress file", async () => {
    const db = await freshTarget("T5");
    const statePath = join(work, "state-other.json");
    writeFileSync(
      statePath,
      JSON.stringify({ manifest_id: "someotherload", target: "rehearsal", done: [] }),
    );
    await expect(
      loadChunks(target(db, "rehearsal"), chunkDir, manifest, statePath, { wait: async () => {} }),
    ).rejects.toThrow(/another load/);
  }, 60_000);
});

describe("refusals (first load only)", () => {
  it("refuses: queue running, target not empty, migrations behind; says go when all is right", async () => {
    const loaded = target((await mf.getD1Database("T1")) as unknown as D1Like, "prod");
    const empty = target((await mf.getD1Database("T5")) as unknown as D1Like, "prod");
    const migrations = readdirSync(migrationsDirFor("facts")).filter((f) => f.endsWith(".sql"));
    const running = await coreWithQueue(false);
    const r1 = await firstLoadRefusals({
      facts: loaded,
      core: running,
      localFactsMigrations: [...migrations, "9999_future.sql"],
      manifest,
      resuming: false,
      keys: noKeys,
    });
    expect(r1.join("\n")).toMatch(/behind/);
    expect(r1.join("\n")).toMatch(/queue isn't paused/);
    expect(r1.join("\n")).toMatch(/isn't empty/);
    const paused = await coreWithQueue(true);
    expect(
      await firstLoadRefusals({
        facts: empty,
        core: paused,
        localFactsMigrations: migrations,
        manifest,
        resuming: false,
        keys: noKeys,
      }),
    ).toEqual([]);
    // Resuming its own load is the one non-empty case allowed.
    expect(
      await firstLoadRefusals({
        facts: loaded,
        core: paused,
        localFactsMigrations: migrations,
        manifest,
        resuming: true,
        keys: noKeys,
      }),
    ).toEqual([]);
  }, 60_000);
});

describe("kill switches during a first load (go-live, Archie 2026-12-12)", () => {
  const migrations = () => readdirSync(migrationsDirFor("facts")).filter((f) => f.endsWith(".sql"));
  const refusals = async (
    sw: { global?: boolean | null; market_map?: boolean | null },
    globalDefaultOn = false,
  ) =>
    firstLoadRefusals({
      facts: target((await mf.getD1Database("T5")) as unknown as D1Like, "prod"),
      core: await coreWithQueue(true, sw),
      localFactsMigrations: migrations(),
      manifest,
      resuming: false,
      keys: noKeys,
      globalDefaultOn,
    });

  it("fails: refuses with the global switch off, with market_map's switch off, or with both off", async () => {
    expect((await refusals({ global: false })).join("\n")).toMatch(
      /^the global switch is off: both must be ON/,
    );
    expect((await refusals({ market_map: false })).join("\n")).toMatch(
      /^market_map's own switch is off/,
    );
    expect((await refusals({ market_map: null })).join("\n")).toMatch(/market_map's own switch/);
    expect((await refusals({ global: false, market_map: false })).join("\n")).toMatch(
      /the global switch and market_map's own switch are off/,
    );
  }, 60_000);

  it("passes: both ON goes; a missing global row follows kill_switch_default_on (fails closed without it)", async () => {
    expect(await refusals({})).toEqual([]);
    expect(await refusals({ global: null }, true)).toEqual([]);
    expect((await refusals({ global: null }, false)).join("\n")).toMatch(/global switch is off/);
  }, 60_000);

  it("fails: fails closed when it can't read the switches", async () => {
    const broken = {
      name: "core",
      select: async () => {
        throw new Error("network");
      },
    };
    expect(await switchesRefusal(broken, { globalDefaultOn: true })).toMatch(
      /couldn't check production's kill switches/,
    );
  });

  it("fails: either switch turned off mid-load stops it before the next chunk; resumes once ON again", async () => {
    const db = await freshTarget("T9");
    const statePath = join(work, "state-t9.json");
    let core = await coreWithQueue(true);
    let n = 0;
    const check = async () => {
      // Someone presses "Go live" while chunk 2 loads.
      if (++n === 2) core = await coreWithQueue(true, { global: false });
      return switchesRefusal(core, { globalDefaultOn: true });
    };
    const t = target(db, "prod");
    await expect(
      loadChunks(t, chunkDir, manifest, statePath, { wait: async () => {}, beforeChunk: check }),
    ).rejects.toThrow(/stopped before .*the global switch is off/);
    expect(t.applied).toHaveLength(1);
    // market_map turned on instead: still stopped, nothing applied.
    core = await coreWithQueue(true, { market_map: false });
    const again = target(db, "prod");
    await expect(
      loadChunks(again, chunkDir, manifest, statePath, {
        wait: async () => {},
        beforeChunk: () => switchesRefusal(core, { globalDefaultOn: true }),
      }),
    ).rejects.toThrow(/market_map's own switch is off/);
    expect(again.applied).toHaveLength(0);
    core = await coreWithQueue(true);
    const resumed = target(db, "prod");
    await loadChunks(resumed, chunkDir, manifest, statePath, {
      wait: async () => {},
      beforeChunk: () => switchesRefusal(core, { globalDefaultOn: true }),
    });
    expect(await verifyLoad(resumed, manifest)).toEqual([]);
    await coreWithQueue(true);
  }, 120_000);

  it("passes: the lock is written to core at the start and cleared after verification", async () => {
    const core = await coreWithQueue(true);
    const dir = mkdtempSync(join(work, "lock-"));
    await takeLoadLock(core, dir, "load-abc", "2026-12-12T10:00:00.000Z");
    const held = await core.select<{ value: string }>("SELECT value FROM controls WHERE key = ?", [
      FIRST_LOAD_LOCK,
    ]);
    expect(JSON.parse(held[0]?.value ?? "null")).toEqual({
      load_id: "load-abc",
      started_at: "2026-12-12T10:00:00.000Z",
    });
    // A resumed load rewrites the same row (no duplicate, no error).
    await takeLoadLock(core, dir, "load-abc", "2026-12-12T11:00:00.000Z");
    await releaseLoadLock(core, dir);
    expect(
      await core.select("SELECT value FROM controls WHERE key = ?", [FIRST_LOAD_LOCK]),
    ).toEqual([]);
  }, 60_000);

  it("passes: the sources table (configuration, seeded by migration) is never carried by a load", () => {
    expect(NOT_LOADED).toContain("sources");
    expect(Object.keys(manifest.totals)).not.toContain("sources");
  });
});

describe("Companies House keys in production (the queue pause doesn't stop their jobs)", () => {
  it("refuses at the start while CH_API_KEY or CH_STREAM_KEY is set, and when it can't check", async () => {
    const empty = target((await mf.getD1Database("T5")) as unknown as D1Like, "prod");
    const paused = await coreWithQueue(true);
    const migrations = readdirSync(migrationsDirFor("facts")).filter((f) => f.endsWith(".sql"));
    const refusals = (keys: () => Promise<string[]>) =>
      firstLoadRefusals({
        facts: empty,
        core: paused,
        localFactsMigrations: migrations,
        manifest,
        resuming: false,
        keys,
      });
    expect((await refusals(async () => ["CH_API_KEY"])).join("\n")).toMatch(
      /CH_API_KEY is set in production/,
    );
    expect((await refusals(async () => ["CH_STREAM_KEY", "CH_API_KEY"])).join("\n")).toMatch(
      /CH_API_KEY and CH_STREAM_KEY are set/,
    );
    // Fails closed.
    expect(
      (
        await refusals(async () => {
          throw new Error("not logged in");
        })
      ).join("\n"),
    ).toMatch(/couldn't check production's keys/);
    // Resuming doesn't skip the check.
    expect(
      await firstLoadRefusals({
        facts: empty,
        core: paused,
        localFactsMigrations: migrations,
        manifest,
        resuming: true,
        keys: async () => ["CH_STREAM_KEY"],
      }),
    ).toHaveLength(1);
    expect(await refusals(noKeys)).toEqual([]);
  }, 60_000);

  it("stops before the next chunk when a key appears mid-load, then resumes once it's removed", async () => {
    const db = await freshTarget("T7");
    const t = target(db, "prod");
    const statePath = join(work, "state-t7.json");
    let names: string[] = [];
    let checks = 0;
    const probe = async () => {
      checks++;
      return names;
    };
    // Someone adds CH_STREAM_KEY while chunk 2 is loading.
    const add = (n: number) => async () => {
      if (checks === n) names = ["CH_STREAM_KEY"];
      return keysRefusal(probe);
    };
    await expect(
      loadChunks(t, chunkDir, manifest, statePath, { wait: async () => {}, beforeChunk: add(2) }),
    ).rejects.toThrow(/stopped before .*CH_STREAM_KEY is set in production/);
    // Exactly the chunks before the key appeared went in; nothing after.
    expect(t.applied).toHaveLength(2);
    const state = JSON.parse(readFileSync(statePath, "utf8"));
    expect(state.done).toHaveLength(2);
    // Still set: the rerun stops at the same place, before applying anything.
    const again = target(db, "prod");
    await expect(
      loadChunks(again, chunkDir, manifest, statePath, {
        wait: async () => {},
        beforeChunk: () => keysRefusal(probe),
      }),
    ).rejects.toThrow(FirstLoadError);
    expect(again.applied).toHaveLength(0);
    // Removed: the rerun resumes and finishes, every count exact, no chunk twice.
    names = [];
    const resumed = target(db, "prod");
    await loadChunks(resumed, chunkDir, manifest, statePath, {
      wait: async () => {},
      beforeChunk: () => keysRefusal(probe),
    });
    expect(resumed.applied).toHaveLength(manifest.chunks.length - 2);
    expect(await verifyLoad(resumed, manifest)).toEqual([]);
  }, 120_000);

  it("checks before every retry of a failed chunk too", async () => {
    const db = await freshTarget("T8");
    const t = target(db, "prod", { failNext: 1 });
    let calls = 0;
    await expect(
      loadChunks(t, chunkDir, manifest, join(work, "state-t8.json"), {
        wait: async () => {},
        // Fine for the first attempt; the key appears before the retry.
        beforeChunk: async () => (++calls >= 2 ? "CH_API_KEY is set in production" : null),
      }),
    ).rejects.toThrow(/CH_API_KEY/);
    expect(t.applied).toHaveLength(0);
  }, 60_000);

  it("reads the Worker's secret names from wrangler (names only)", async () => {
    const seen: string[][] = [];
    const probe = wranglerSecretNames("agent-engine", {
      cwd: ".",
      run: (args) => {
        seen.push(args);
        return 'Proxy warning\n[{"name":"CH_API_KEY","type":"secret_text"},{"name":"X402_PAY_TO","type":"secret_text"}]';
      },
    });
    expect(await probe()).toEqual(["CH_API_KEY", "X402_PAY_TO"]);
    expect(seen[0]).toEqual(["secret", "list", "--name", "agent-engine", "--format", "json"]);
    expect(await keysRefusal(probe)).toMatch(/CH_API_KEY is set/);
  });
});

describe("read-only connections", () => {
  it("refuse anything but one SELECT", async () => {
    for (const bad of [
      "DELETE FROM entities",
      "INSERT INTO x VALUES (1)",
      "SELECT 1; DROP TABLE entities",
      "WITH x AS (SELECT 1) DELETE FROM entities",
      "PRAGMA writable_schema = 1",
    ])
      expect(() => assertReadOnly(bad), bad).toThrow(ReadOnlyError);
    expect(() => assertReadOnly("SELECT ';DROP' AS s")).not.toThrow();
    expect(() => assertReadOnly("WITH x AS (SELECT 1) SELECT * FROM x")).not.toThrow();
    const d = readOnlyDriver({ select: async () => [] });
    await expect(d.run("UPDATE entities SET name = 'x'")).rejects.toThrow(ReadOnlyError);
    await expect(d.batch([])).rejects.toThrow(ReadOnlyError);
    const http = httpReadOnlyD1({
      name: "p",
      accountId: "a",
      databaseId: "d",
      token: "t",
      fetch: (async () => new Response("{}")) as unknown as typeof fetch,
    });
    await expect(http.applyFile("x.sql")).rejects.toThrow(/read-only/);
    await expect(http.select("DELETE FROM entities")).rejects.toThrow(ReadOnlyError);
  });

  it("inline parameters safely for wrangler's --command", () => {
    expect(inlineParams("SELECT * FROM t WHERE a > ? LIMIT ?", ["O'Brien", 5])).toBe(
      "SELECT * FROM t WHERE a > 'O''Brien' LIMIT 5",
    );
    expect(() => inlineParams("SELECT ?", [])).toThrow();
  });
});
