// Gate for prod:first-load (brain/build-reports/v4-phase3-import-plan.md):
//   pnpm gate:first-load   → docs/gates/first-load.md
// Fixtures only here (a local D1 stands in for production). The throwaway remote rehearsal and the
// production load are Archie's, from his laptop (docs/runbooks/first-load.md); they're listed as live
// pending until their reports come back.
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { type GateCriterion, gateMarkdown } from "@ae/agent-runner";
import { ROOT } from "./lib.ts";

const SUITES: { file: string; criterion: string }[] = [
  {
    file: "tests/first-load.test.ts",
    criterion:
      "Fixtures: measure → one-line chunks under 100 KB → load into a local D1 → exact counts → M0 comparison read-only; resume after a stop (no chunk twice); retry after a failed chunk; stop on an unexplained partial load; refusals (queue running, target not empty, migrations behind, a Companies House key set in production); a key appearing mid-load stops it before the next chunk and the rerun resumes; read-only connections refuse writes",
  },
  {
    file: "packages/storage/src/__tests__/placement.test.ts",
    criterion: "Placement: every SQL string in packages/storage touches one store",
  },
  {
    file: "tests/architecture.test.ts",
    criterion: "Architecture: no D1 access outside packages/storage",
  },
  {
    file: "packages/verification/src/__tests__/sector-place.test.ts",
    criterion: "Sector/place at ingest and the M0 comparison",
  },
];

const dir = mkdtempSync(join(tmpdir(), "gate-first-load-"));
const out = join(dir, "vitest.json");
try {
  execFileSync(
    "pnpm",
    [
      "exec",
      "vitest",
      "run",
      ...SUITES.map((s) => s.file),
      "--reporter=json",
      `--outputFile=${out}`,
    ],
    { cwd: ROOT, stdio: "pipe" },
  );
} catch {
  // failures are read from the report
}
const report = JSON.parse(readFileSync(out, "utf8")) as {
  testResults: { name: string; assertionResults: { title: string; status: string }[] }[];
};
rmSync(dir, { recursive: true, force: true });

const criteria: GateCriterion[] = SUITES.map((s) => {
  const r = report.testResults.find((t) => t.name.endsWith(s.file));
  const results = r?.assertionResults ?? [];
  const failed = results.filter((a) => a.status !== "passed");
  return {
    criterion: s.criterion,
    status: r && results.length && !failed.length ? "passed (synthetic)" : "failed",
    evidence: r
      ? `${s.file}: ${results.length - failed.length}/${results.length} tests passed${failed.length ? `; failed: ${failed.map((f) => f.title).join("; ")}` : ""}`
      : `${s.file}: not run`,
  };
});
criteria.push(
  {
    criterion:
      "Remote rehearsal: throwaway D1 created → migrated → loaded → counts verified → compared → deleted; time and cost reported",
    status: "live pending",
    evidence:
      "Archie, from his laptop, after the local import: `pnpm prod:first-load rehearse` writes docs/gates/first-load-rehearsal.md (runbook docs/runbooks/first-load.md).",
  },
  {
    criterion: "Production first load: refusals pass, typed confirmation, load, counts verified",
    status: "live pending",
    evidence: "Archie: `pnpm prod:first-load load`, only after the rehearsal report is approved.",
  },
  {
    criterion: "Post-load comparison with M0, read-only against production",
    status: "live pending",
    evidence:
      "Claude: `pnpm backfill:sector-place --compare-m0 --target production --via http` (SELECT only). Checked against today's empty production on 2026-12-02: 0 companies, 0 changes.",
  },
);

const md = gateMarkdown("first load (prod:first-load)", criteria, [
  "Fixtures: a 400-row synthetic import (fake Companies House files through the normal pipeline) loaded into a local D1 (Miniflare, Cloudflare's own D1 code). Nothing remote was written.",
]);
writeFileSync(resolve(ROOT, "docs/gates/first-load.md"), md);
console.log(md);
if (criteria.some((c) => c.status === "failed")) process.exit(1);
