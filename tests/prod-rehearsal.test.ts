import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { migrate } from "@ae/storage";
import { loadMigrations, migrationsDirFor } from "@ae/storage/migrations-fs";
import { dumpSqlite, sqliteDriver } from "@ae/storage/sqlite";
import { afterEach, describe, expect, it } from "vitest";
import { rehearseOnDumps } from "../apps/api/src/gates/v4-prod-rehearsal.ts";
import { useFixedClock } from "./fixed-clock.ts";

useFixedClock();

const ROOT = join(import.meta.dirname, "..");
const dirs: string[] = [];
const tmp = () => {
  const d = mkdtempSync(join(tmpdir(), "ae-rehearsal-test-"));
  dirs.push(d);
  return d;
};
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

const TRACE = JSON.stringify([
  {
    signal_id: "website_outdated",
    signal_version: 1,
    raw_value: 1,
    normalised: 1,
    weight: 1,
    contribution: 1,
    fact_ids: ["f1"],
  },
]);

/** A stand-in for production as it is today: every migration before v4, plus a few rows. */
async function preV4Production() {
  const d = tmp();
  const before = { core: "0031", facts: "0004", telemetry: "0004" } as const;
  const files: Record<string, string> = {};
  for (const store of ["core", "facts", "telemetry"] as const) {
    files[store] = join(d, `${store}.sqlite`);
    const db = sqliteDriver(files[store]);
    await migrate(
      db,
      loadMigrations(migrationsDirFor(store)).filter((m) => m.name < before[store]),
    );
    if (store === "facts") {
      await db.run(
        "INSERT INTO runs (run_id, kind, started_at, status) VALUES ('r1', 'ingest', '2026-11-20T00:00:00Z', 'succeeded')",
      );
      for (const id of ["01234567", "SC123456", "09876543"])
        await db.run(
          `INSERT INTO entities (entity_id, name, name_normalised, lad_code, sic_codes, source_run_id, updated_at)
           VALUES (?, ?, ?, 'E08000003', '["43210"]', 'r1', '2026-11-20T00:00:00Z')`,
          [id, `CO ${id} LIMITED`, `co ${id}`],
        );
    }
    if (store === "core")
      await db.run(
        `INSERT INTO opportunities (opportunity_id, module, module_version, note_hash, entity_id, as_of, score,
           expected_value_gbp, confidence, trace, lane, explore, status, rank, rationale, run_id, created_at)
         VALUES ('6f1c2a7e-3b4d-4c5e-8f9a-0b1c2d3e4f5a', 'lead_gen_sme_web', 1, '${"a".repeat(64)}',
           '01234567', '2026-11-20', 1, 10, 0.9, '${TRACE}', 'open', 0, 'proposed', 1, NULL, 'r1',
           '2026-11-20T00:00:00Z')`,
      );
    await db.close();
  }
  return {
    core: dumpSqlite(files.core as string),
    facts: dumpSqlite(files.facts as string),
    telemetry: dumpSqlite(files.telemetry as string),
  };
}

describe("pre-deploy rehearsal on a copy of production", () => {
  it("applies the v4 migrations and backfill to the copy and passes the Phase 1 gate", async () => {
    const dumps = await preV4Production();
    const r = await rehearseOnDumps(dumps, tmp(), ROOT);
    const failed = r.criteria.filter((c) => c.status === "failed");
    expect(failed).toEqual([]);
    expect(r.ok).toBe(true);
    expect(r.leadsBefore).toBe(1);
    expect(r.criteria.find((c) => /cleanly/.test(c.criterion))?.evidence).toMatch(
      new RegExp(
        `core migrations before 30, after ${loadMigrations(migrationsDirFor("core")).length}`,
      ),
    );
    expect(r.criteria.some((c) => /3 entities → 3 businesses/.test(c.evidence))).toBe(true);
  });

  it("fails (so nothing deploys) when a migration can't apply to production as it is", async () => {
    const dumps = await preV4Production();
    // Production has drifted: a table v4 wants to create already exists with another shape.
    const drifted = { ...dumps, facts: `${dumps.facts}CREATE TABLE businesses (x TEXT);\n` };
    await expect(rehearseOnDumps(drifted, tmp(), ROOT)).rejects.toThrow();
  });

  it("never writes over an existing file", async () => {
    const dumps = await preV4Production();
    const d = tmp();
    await rehearseOnDumps(dumps, d, ROOT);
    await expect(rehearseOnDumps(dumps, d, ROOT)).rejects.toThrow(/already exists/);
  });
});
