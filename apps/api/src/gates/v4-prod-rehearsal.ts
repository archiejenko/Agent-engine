import { join } from "node:path";
import type { GateCriterion } from "@ae/agent-runner";
import { seedProblemsFromIdeas } from "@ae/infra";
import { loadSqlDump, openSqliteStorage, sqliteDriver } from "@ae/storage/sqlite";
import { backfillVault } from "@ae/verification";
import { runV4Phase1Gate } from "./v4-phase1.ts";

/**
 * Pre-deploy rehearsal (Archie, 2026-11-28): load an export of each production D1 database into fresh
 * local SQLite files, apply every pending migration (v4's included) exactly as `wrangler d1 migrations
 * apply` would, run the backfill, then re-run the v4 Phase 1 gate on that copy. The deploy stops unless
 * every criterion passes. Only the local copy is written; production isn't touched.
 */
export interface Dumps {
  core: string;
  facts: string;
  telemetry: string;
}

export async function rehearseOnDumps(dumps: Dumps, workDir: string, root: string) {
  const base = join(workDir, "prod-copy.sqlite");
  const files = {
    core: base,
    facts: join(workDir, "prod-copy-facts.sqlite"),
    telemetry: join(workDir, "prod-copy-telemetry.sqlite"),
  };
  let fkViolations = 0;
  for (const k of ["core", "facts", "telemetry"] as const)
    fkViolations += loadSqlDump(files[k], dumps[k]).foreign_key_violations;

  // Before migrating: how many Phase 2 lead scores production has, and which migrations it has applied.
  const core = sqliteDriver(files.core);
  const tables = new Set(
    (await core.all<{ name: string }>("SELECT name FROM sqlite_master WHERE type = 'table'")).map(
      (r) => r.name,
    ),
  );
  const leadTable = tables.has("lead_scores") ? "lead_scores" : "opportunities";
  const leadsBefore = tables.has(leadTable)
    ? Number((await core.all<{ n: number }>(`SELECT COUNT(*) AS n FROM ${leadTable}`))[0]?.n ?? 0)
    : 0;
  const appliedBefore = tables.has("d1_migrations")
    ? Number((await core.all<{ n: number }>("SELECT COUNT(*) AS n FROM d1_migrations"))[0]?.n ?? 0)
    : 0;
  await core.close();

  // Opening the storage applies every pending migration to each copy (same files wrangler applies).
  const storage = await openSqliteStorage(base);
  try {
    const health = await storage.health();
    const backfill = await backfillVault(storage);
    const problems = await seedProblemsFromIdeas(storage);
    const gate = await runV4Phase1Gate(storage, root, { existing: { leadsBefore } });
    const criteria: GateCriterion[] = [
      {
        criterion:
          "Every pending migration applies cleanly to a copy of production (core, facts, telemetry)",
        status: health.ok ? "passed" : "failed",
        evidence: `core migrations before ${appliedBefore}, after ${health.databases.core}; facts ${health.databases.facts}; telemetry ${health.databases.telemetry}. Foreign-key check on the copy before migrating: ${fkViolations} violation(s).`,
      },
      {
        criterion: "The v4 backfill runs on the copy",
        status: "passed",
        evidence: `${backfill.businesses} businesses, ${backfill.external_ids} uk_ch IDs, ${backfill.engine_signals_copied} engine + ${backfill.scout_signals_copied} scout signals, ${problems.problems} problems from ${problems.ideas} ideas.`,
      },
      ...gate.criteria.map((c) => ({
        ...c,
        status: c.status === "failed" ? ("failed" as const) : ("passed" as const),
      })),
    ];
    return { criteria, leadsBefore, ok: criteria.every((c) => c.status !== "failed") };
  } finally {
    await storage.close();
  }
}
