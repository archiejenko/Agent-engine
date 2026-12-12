// First load of a gated local Companies House import into production (FIRST LOAD ONLY).
// Plan: brain/build-reports/v4-phase3-import-plan.md. Runbook: docs/runbooks/first-load.md.
//
//   pnpm prod:first-load plan        # checks the local import, writes the chunks, prints size and cost
//   pnpm prod:first-load rehearse    # throwaway remote D1: create → migrate → load → verify → compare → delete
//   pnpm prod:first-load load        # production (agent-engine-facts): refusals, typed confirmation, load, verify
//   pnpm prod:first-load cleanup     # deletes a rehearsal database a stopped run left behind
//
// Every remote step is resumable: run the same command again and it carries on (state in
// data/first-load/<load id>/). The monthly refresh is a separate design, not this command.
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { join, resolve } from "node:path";
import { createInterface } from "node:readline/promises";
import { parseArgs } from "node:util";
import { loadInfraConfig, loadInfraPricesConfig, loadUniverseConfig } from "@ae/config";
import { SqlStorage } from "@ae/storage";
import {
  type WranglerD1,
  wranglerCreate,
  wranglerD1,
  wranglerDelete,
  wranglerSecretNames,
} from "@ae/storage/d1-remote";
import {
  firstLoadRefusals,
  inspectLocalImport,
  KEYS_MUST_BE_UNSET,
  type KeyProbe,
  keysRefusal,
  type LoadManifest,
  loadChunks,
  readOnlyDriver,
  releaseLoadLock,
  switchesRefusal,
  takeLoadLock,
  verifyLoad,
  writeChunks,
} from "@ae/storage/first-load";
import { migrationsDirFor } from "@ae/storage/migrations-fs";
import { storePaths } from "@ae/storage/sqlite";
import { compareWithM0 } from "@ae/verification";
import { log, openDb, ROOT } from "./lib.ts";

const { values, positionals } = parseArgs({
  allowPositionals: true,
  options: {
    db: { type: "string" },
    "chunk-mb": { type: "string", default: "250" },
    "min-companies": { type: "string", default: "10000" },
  },
});
const MODE = positionals[0] ?? "plan";
if (!["plan", "rehearse", "load", "cleanup"].includes(MODE))
  throw new Error("usage: pnpm prod:first-load plan | rehearse | load | cleanup");

const DB = resolve(values.db ?? process.env.AE_DB ?? join(ROOT, "data/dev.sqlite"));
const files = storePaths(DB);
const WORK = join(ROOT, "data/first-load");
const wrangler = { cwd: ROOT };
const wranglerConfig = readFileSync(join(ROOT, "apps/api/wrangler.jsonc"), "utf8");
const nameOf = (binding: string) => {
  const m = wranglerConfig.match(
    new RegExp(`"binding":\\s*"${binding}",\\s*"database_name":\\s*"([^"]+)"`),
  );
  if (!m?.[1]) throw new Error(`no D1 database for binding ${binding} in apps/api/wrangler.jsonc`);
  return m[1];
};
const workerName = (() => {
  const m = wranglerConfig.match(/"name":\s*"([^"]+)"/);
  if (!m?.[1]) throw new Error("no Worker name in apps/api/wrangler.jsonc");
  return m[1];
})();
/**
 * The production keys check: the Worker's secrets (names only), plus any of the keys named in
 * wrangler.jsonc (a var or a Secrets Store binding would also reach the Worker).
 */
const productionKeys: KeyProbe = async () => [
  ...(await wranglerSecretNames(workerName, wrangler)()),
  ...KEYS_MUST_BE_UNSET.filter((k) => wranglerConfig.includes(`"${k}"`)),
];
/** What a missing global switch row means in production (infra.json `kill_switch_default_on`). */
const globalDefaultOn = loadInfraConfig().kill_switch_default_on;
const fmt = (n: number) => n.toLocaleString("en-GB");
const mb = (b: number) => `${(b / 1e6).toFixed(1)} MB`;

/** Step 1: the local import must have passed its own gate (as `pnpm gate:phase1` judges it). */
async function localGate(): Promise<void> {
  const min = Number(values["min-companies"]);
  const storage = await openDb(DB);
  try {
    const universe = loadUniverseConfig();
    const u = await storage.universe.counts(universe.name);
    const progress = await storage.progress.summary(`companies_house:${universe.name}`);
    const unanchored = await storage.stats.unanchoredMembers(universe.name);
    const ok = u.included >= min && progress.done >= min && unanchored.length === 0;
    log(
      `local gate: ${fmt(u.included)} in the universe, ${fmt(progress.done)} pulled from the API, ${fmt(unanchored.length)} unanchored → ${ok ? "MET" : "NOT MET"}`,
    );
    if (!ok)
      throw new Error(
        `the local import hasn't passed its gate (needs ≥ ${fmt(min)}, 100% anchored): run pnpm gate:phase1`,
      );
  } finally {
    await storage.close();
  }
}

/** Writes (or reuses) the chunks for this import and prints what a load would cost. */
function prepare(): { manifest: LoadManifest; dir: string } {
  const local = inspectLocalImport(files);
  if (local.otherStores.length)
    throw new Error(
      `the local import wrote outside the companies database, which a first load doesn't carry: ${local.otherStores.map((o) => `${o.store}.${o.table} (${o.rows})`).join(", ")}`,
    );
  const tmp = join(WORK, "_new");
  rmSync(tmp, { recursive: true, force: true });
  const manifest = writeChunks(files.facts, tmp, { chunkBytes: Number(values["chunk-mb"]) * 1e6 });
  const dir = join(WORK, manifest.id);
  if (existsSync(dir)) rmSync(tmp, { recursive: true, force: true });
  else {
    mkdirSync(WORK, { recursive: true });
    // Same content, same id: a re-run reuses the chunks it already wrote (and its progress).
    renameSync(tmp, dir);
  }
  const prices = loadInfraPricesConfig() as unknown as {
    rates: Record<string, { usd_per_unit: number; included_per_month: number }>;
  };
  const w = prices.rates.d1_row_written;
  const s = prices.rates.d1_storage_gb_month;
  const rows = manifest.tables.reduce((a, t) => a + t.rows, 0);
  const writes = manifest.tables.reduce((a, t) => a + t.writes, 0);
  const bytes = manifest.tables.reduce((a, t) => a + t.bytes, 0);
  const sql = manifest.chunks.reduce((a, c) => a + c.bytes, 0);
  console.table(
    Object.fromEntries(
      manifest.tables.map((t) => [
        t.table,
        { rows: t.rows, indexes: t.indexes, "rows written": t.writes, size: mb(t.bytes) },
      ]),
    ),
  );
  console.log(
    `Load id ${manifest.id}: ${manifest.chunks.length} chunk(s), ${mb(sql)} of SQL, in ${dir}`,
  );
  console.log(
    `Rows ${fmt(rows)}; rows written incl. index writes ${fmt(writes)}; size ≈ ${mb(bytes)} (limit 10 GB per database).`,
  );
  console.log(
    `Cost: $0 if this month's ${fmt(w?.included_per_month ?? 0)} included writes aren't used up; at most $${(writes * (w?.usd_per_unit ?? 0) || 0).toFixed(2)} if they are. Storage: ${(bytes / 1e9).toFixed(2)} GB of the ${s?.included_per_month ?? 0} GB included (then $${s?.usd_per_unit ?? 0}/GB-month).`,
  );
  if (bytes > 10e9) throw new Error("over D1's 10 GB per-database limit");
  return { manifest, dir };
}

async function compare(target: WranglerD1) {
  const c = await compareWithM0(new SqlStorage(readOnlyDriver(target)), { log });
  console.log(
    `Compared ${fmt(c.companies)} companies with M0 (read only): sector would change for ${fmt(c.sector_changed)}, place for ${fmt(c.place_changed)}; no SIC → unclassified ${fmt(c.by_reason.no_sic_now_unclassified)}; dormant 99999: ${fmt(c.dormant_99999.total)} (${fmt(c.dormant_99999.changed)} change); other ${fmt(c.by_reason.other)}.`,
  );
  return c;
}

const ms = () => Date.now();
const took = (t: number) => `${((Date.now() - t) / 1000).toFixed(0)} s`;

if (MODE === "plan") {
  await localGate();
  prepare();
  console.log("Nothing remote was touched. Next: pnpm prod:first-load rehearse");
}

if (MODE === "cleanup") {
  const left = existsSync(WORK)
    ? readdirSync(WORK)
        .map((d) => join(WORK, d, "rehearsal.json"))
        .filter((f) => existsSync(f))
    : [];
  if (!left.length) console.log("No rehearsal database recorded; nothing to clean up.");
  for (const f of left) {
    const r = JSON.parse(readFileSync(f, "utf8")) as { db: string };
    console.log(`Deleting the rehearsal database ${r.db} (Wrangler asks you to confirm)…`);
    wranglerDelete(r.db, wrangler);
    rmSync(f);
    rmSync(join(f, "..", "state-rehearsal.json"), { force: true });
  }
}

if (MODE === "rehearse") {
  await localGate();
  const { manifest, dir } = prepare();
  const recordPath = join(dir, "rehearsal.json");
  const rec = existsSync(recordPath)
    ? (JSON.parse(readFileSync(recordPath, "utf8")) as {
        db: string;
        migrated: boolean;
        timings: Record<string, string>;
      })
    : {
        db: `agent-engine-facts-rehearsal-${new Date().toISOString().slice(0, 16).replace(/[-:T]/g, "")}`,
        migrated: false,
        timings: {} as Record<string, string>,
      };
  const save = () => writeFileSync(recordPath, `${JSON.stringify(rec, null, 2)}\n`);
  const target = wranglerD1(rec.db, wrangler);
  if (!existsSync(recordPath)) {
    const t = ms();
    log(`creating the throwaway database ${rec.db}`);
    wranglerCreate(rec.db, wrangler);
    rec.timings.create = took(t);
    save();
  } else log(`resuming with the throwaway database ${rec.db}`);
  let failed: Error | null = null;
  let report = "";
  try {
    if (!rec.migrated) {
      const t = ms();
      const migDir = migrationsDirFor("facts");
      for (const f of readdirSync(migDir)
        .filter((x) => x.endsWith(".sql"))
        .sort())
        await target.applyFile(join(migDir, f));
      rec.migrated = true;
      rec.timings.migrate = took(t);
      save();
    }
    let t = ms();
    const state = await loadChunks(target, dir, manifest, join(dir, "state-rehearsal.json"), {
      log,
    });
    rec.timings.load = rec.timings.load ?? took(t);
    save();
    t = ms();
    const diff = await verifyLoad(target, manifest, state.baseline);
    rec.timings.verify = took(t);
    if (diff.length) throw new Error(`counts differ: ${JSON.stringify(diff)}`);
    t = ms();
    const c = await compare(target);
    rec.timings.compare = took(t);
    const info = target.info();
    const writes = manifest.tables.reduce((a, x) => a + x.writes, 0);
    report = [
      "# First-load rehearsal (throwaway remote D1)",
      "",
      `Run ${new Date().toISOString()} from Archie's laptop into \`${rec.db}\`, deleted afterwards.`,
      "",
      "| Step | Time |",
      "|---|---|",
      ...Object.entries(rec.timings).map(([k, v]) => `| ${k} | ${v} |`),
      "",
      `- Load id \`${manifest.id}\`: ${manifest.chunks.length} chunk(s).`,
      `- Rows written: ${state.rows_written ? fmt(state.rows_written) + " (D1's own count)" : "not reported by Wrangler"}; expected incl. index writes ${fmt(writes)}.`,
      `- Database size: ${info.file_size ? mb(info.file_size) : "not reported"} (limit 10 GB).`,
      `- Counts: every table matches the local import (${Object.keys(manifest.totals).length} tables).`,
      `- M0 comparison: ${fmt(c.companies)} companies; sector changes ${fmt(c.sector_changed)} (no SIC → unclassified ${fmt(c.by_reason.no_sic_now_unclassified)}; other ${fmt(c.by_reason.other)}); dormant 99999: ${fmt(c.dormant_99999.total)}; place changes ${fmt(c.place_changed)}.`,
      `- Cost: within the monthly allowances unless already used up; at most $${(writes * 1e-6).toFixed(2)} in rows written.`,
      "",
    ].join("\n");
  } catch (e) {
    failed = e as Error;
  }
  // Delete the throwaway database whatever happened, unless the load itself stopped part-way (then
  // the same command resumes it; `cleanup` deletes it if you'd rather start again).
  const resumable =
    failed && /failed|retrying|counts match neither/.test(failed.message) && !report;
  if (!resumable) {
    log(`deleting the throwaway database ${rec.db} (Wrangler asks you to confirm)`);
    wranglerDelete(rec.db, wrangler);
    rmSync(recordPath, { force: true });
    rmSync(join(dir, "state-rehearsal.json"), { force: true });
  }
  if (report) {
    const out = join(ROOT, "docs/gates/first-load-rehearsal.md");
    writeFileSync(out, report);
    console.log(report);
    console.log(`Report written to ${out}. Send it to Claude, or commit it.`);
  }
  if (failed) {
    console.error(
      resumable
        ? `Stopped part-way: ${failed.message}\nRun the same command again to carry on, or pnpm prod:first-load cleanup to delete the throwaway database.`
        : `The rehearsal failed and its database was deleted: ${failed.message}`,
    );
    process.exit(1);
  }
}

if (MODE === "load") {
  await localGate();
  const { manifest, dir } = prepare();
  const facts = wranglerD1(nameOf("FACTS"), wrangler);
  const core = wranglerD1(nameOf("DB"), wrangler);
  const statePath = join(dir, "state-production.json");
  const resuming = existsSync(statePath);
  // Refusals (first load only).
  const refusals = await firstLoadRefusals({
    facts,
    core,
    localFactsMigrations: readdirSync(migrationsDirFor("facts")).filter((f) => f.endsWith(".sql")),
    manifest,
    resuming,
    keys: productionKeys,
    globalDefaultOn,
  });
  if (refusals.length) throw new Error(`not loading:\n- ${refusals.join("\n- ")}`);
  if (!resuming) {
    const rl = createInterface({ input: process.stdin, output: process.stdout });
    const answer = await rl.question(`Type "${facts.name}" to load into production: `);
    rl.close();
    if (answer.trim() !== facts.name) throw new Error("not confirmed; nothing was written");
  } else log("resuming the production load where it stopped");
  // The lock (go-live, Archie 2026-12-12): mapping refuses while it exists, even with the switches off.
  // It stays if the load stops part-way, and is cleared only once every count is verified.
  await takeLoadLock(core, dir, manifest.id);
  log(`lock taken in ${core.name}: mapping refuses until this load is verified`);
  const t = ms();
  const state = await loadChunks(facts, dir, manifest, statePath, {
    log,
    // A key added, or either switch turned off, mid-load stops it before the next chunk (resumable
    // once that's fixed).
    beforeChunk: async () =>
      (await keysRefusal(productionKeys)) ?? (await switchesRefusal(core, { globalDefaultOn })),
  });
  const diff = await verifyLoad(facts, manifest, state.baseline);
  if (diff.length) throw new Error(`counts differ after the load: ${JSON.stringify(diff)}`);
  await releaseLoadLock(core, dir);
  log("lock cleared: the load is verified");
  console.log(
    `Loaded and verified in ${took(t)}: every table matches the local import. Resume the queue (Engine sheet), then tell Claude to run the read-only comparison.`,
  );
}
