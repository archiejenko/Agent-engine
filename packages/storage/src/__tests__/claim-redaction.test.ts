import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { migrate } from "../migrate.ts";
import { loadMigrations, migrationsDirFor } from "../migrations-fs.ts";
import { sqliteDriver } from "../sqlite.ts";

/**
 * Hardening for erasure's claim redaction (Archie, PR #20 review, 2026-12-22). The append-only trigger lets
 * one edit through: erasure's marker on a claim that isn't from Companies House. These tests keep both
 * halves of that true as the schema and the source registry grow.
 */
const REDACTION_COLUMNS = new Set(["value", "evidence", "redacted_reason", "redacted_at"]);
const CH_PREFIX = "companies_house";

describe("claims_no_update covers every column", () => {
  it("every claims column except the four redaction columns must stay unchanged through a redaction", async () => {
    const db = sqliteDriver(":memory:");
    await migrate(db, loadMigrations(migrationsDirFor("facts")));
    const cols = (await db.all<{ name: string }>("PRAGMA table_info(claims)")).map((c) => c.name);
    expect(cols).toEqual(expect.arrayContaining([...REDACTION_COLUMNS, "claim_id", "source"]));
    const [t] = await db.all<{ sql: string }>(
      "SELECT sql FROM sqlite_master WHERE type = 'trigger' AND name = 'claims_no_update'",
    );
    const sql = t?.sql ?? "";
    // The columns the trigger requires unchanged: `NEW.x = OLD.x` or `NEW.x IS OLD.x`.
    const pinned = new Set(
      [...sql.matchAll(/NEW\.(\w+)\s+(?:=|IS)\s+OLD\.(\w+)/g)]
        .filter((m) => m[1] === m[2])
        .map((m) => m[1] as string),
    );
    const missing = cols.filter((c) => !REDACTION_COLUMNS.has(c) && !pinned.has(c));
    // A new column must be added to the trigger's unchanged list, or a redaction could edit it.
    expect(missing).toEqual([]);
    // And no redaction column is pinned by mistake (that would block erasure itself).
    expect([...pinned].filter((c) => REDACTION_COLUMNS.has(c))).toEqual([]);
  });

  it("the check catches a column the trigger doesn't pin (positive control)", async () => {
    const db = sqliteDriver(":memory:");
    await migrate(db, loadMigrations(migrationsDirFor("facts")));
    await db.run("ALTER TABLE claims ADD COLUMN some_future_column TEXT");
    const cols = (await db.all<{ name: string }>("PRAGMA table_info(claims)")).map((c) => c.name);
    const [t] = await db.all<{ sql: string }>(
      "SELECT sql FROM sqlite_master WHERE type = 'trigger' AND name = 'claims_no_update'",
    );
    const pinned = new Set(
      [...(t?.sql ?? "").matchAll(/NEW\.(\w+)\s+(?:=|IS)\s+OLD\.\1\b/g)].map((m) => m[1]),
    );
    expect(cols.filter((c) => !REDACTION_COLUMNS.has(c) && !pinned.has(c))).toEqual([
      "some_future_column",
    ]);
  });
});

describe("Companies House sources all carry the prefix the trigger refuses", () => {
  const ROOT = resolve(import.meta.dirname, "../../../..");
  const raw = JSON.parse(readFileSync(join(ROOT, "packages/config/src/sources.json"), "utf8"));
  const sources: { source_id: string; name: string; terms_url: string | null }[] =
    raw.sources ?? raw;
  /**
   * sources.json has no publisher field, so the publisher is read from two signals and either one is
   * enough: the name says Companies House, or its terms live on a Companies House domain.
   */
  const CH_HOSTS = ["companieshouse.gov.uk", "company-information.service.gov.uk"];
  const isCompaniesHouse = (s: (typeof sources)[number]) => {
    if (/^companies house\b/i.test(s.name.trim())) return true;
    if (!s.terms_url) return false;
    const host = new URL(s.terms_url).hostname.toLowerCase();
    return CH_HOSTS.some((h) => host === h || host.endsWith(`.${h}`));
  };

  it("finds the Companies House sources (positive control)", () => {
    expect(
      sources
        .filter(isCompaniesHouse)
        .map((s) => s.source_id)
        .sort(),
    ).toEqual(["companies_house", "companies_house_accounts", "companies_house_bulk"]);
  });

  it("every Companies House source id starts with the prefix", () => {
    expect(
      sources.filter(isCompaniesHouse).filter((s) => !s.source_id.startsWith(CH_PREFIX)),
    ).toEqual([]);
  });

  it("no other source id starts with it (it would be shielded from erasure by mistake)", () => {
    expect(
      sources.filter(
        (s) => !isCompaniesHouse(s) && s.source_id.toLowerCase().startsWith(CH_PREFIX),
      ),
    ).toEqual([]);
  });

  it("the trigger and the erasure store use that same prefix", () => {
    const mig = readFileSync(join(migrationsDirFor("facts"), "0011_claim_redaction.sql"), "utf8");
    expect(mig).toContain(`OLD.source NOT LIKE '${CH_PREFIX}%'`);
    const store = readFileSync(join(ROOT, "packages/storage/src/erasure.ts"), "utf8");
    expect(store).toContain(`const CH_SOURCE = "${CH_PREFIX}%"`);
  });
});
