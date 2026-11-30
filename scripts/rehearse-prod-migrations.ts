import { execFileSync } from "node:child_process";
import { appendFileSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { gateMarkdown } from "@ae/agent-runner";
import { rehearseOnDumps } from "../apps/api/src/gates/v4-prod-rehearsal.ts";
import { ROOT } from "./lib.ts";

// Pre-deploy rehearsal (Archie, 2026-11-28). `pnpm cf:deploy` runs this before anything is deployed:
// 1. export each production D1 database (`wrangler d1 export <db> --remote`; read-only, but it blocks
//    other requests to that database while it runs — seconds at today's size);
// 2. load the exports into local SQLite files, apply every pending migration, run the v4 backfill and
//    re-run the v4 Phase 1 gate on the copy;
// 3. delete the copy (it holds production data), and exit non-zero on any failure so nothing deploys.
// `--from <dir>` uses existing core.sql / facts.sql / telemetry.sql instead of exporting (for testing).
const { values } = parseArgs({ options: { from: { type: "string" } } });
// The database names come from the Worker's Wrangler config (the only place they're written, so no
// loader can point at production). Exports only read; everything written is a local temp file.
const wrangler = readFileSync(join(ROOT, "apps/api/wrangler.jsonc"), "utf8");
const nameOf = (binding: string) => {
  const m = wrangler.match(
    new RegExp(`"binding":\\s*"${binding}",\\s*"database_name":\\s*"([^"]+)"`),
  );
  if (!m?.[1]) throw new Error(`no D1 database for binding ${binding} in apps/api/wrangler.jsonc`);
  return m[1];
};
const DATABASES = { core: "DB", facts: "FACTS", telemetry: "TELEMETRY" } as const;

const work = mkdtempSync(join(tmpdir(), "ae-prod-copy-"));
let ok = false;
try {
  const dir = values.from ?? work;
  if (!values.from)
    for (const [store, binding] of Object.entries(DATABASES)) {
      const name = nameOf(binding);
      console.log(`Exporting the ${binding} database (read-only)…`);
      execFileSync(
        "pnpm",
        [
          "--filter",
          "@ae/api",
          "exec",
          "wrangler",
          "d1",
          "export",
          name,
          "--remote",
          "--skip-confirmation",
          `--output=${join(dir, `${store}.sql`)}`,
        ],
        { stdio: ["ignore", "ignore", "inherit"] },
      );
    }
  const read = (s: string) => readFileSync(join(dir, `${s}.sql`), "utf8");
  const r = await rehearseOnDumps(
    { core: read("core"), facts: read("facts"), telemetry: read("telemetry") },
    work,
    ROOT,
  );
  ok = r.ok;
  // Counts only: the report never prints a row of production data.
  const md = gateMarkdown("v4 pre-deploy rehearsal (copy of production)", r.criteria, [
    "Run on a local copy of the production D1 databases; production itself was only read (exported). The copy is deleted after this run.",
  ]).replace(
    "on SYNTHETIC data with fake external systems",
    "on a COPY OF PRODUCTION, with fake source adapters",
  );
  console.log(md);
  if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, md);
} finally {
  rmSync(work, { recursive: true, force: true });
}
if (!ok) {
  console.error("The rehearsal failed: nothing will be deployed. Read the table above.");
  process.exit(1);
}
console.log("Rehearsal passed: the deploy may go ahead.");
