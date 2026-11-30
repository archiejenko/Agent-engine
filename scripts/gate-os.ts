// Agent Engine OS gates (brain/build-reports/os-missions-plan.md §9).
//   pnpm gate:os --phase M0        → docs/gates/os-m0.md
// Synthetic data and fakes only; nothing external happens. The browser checks run through vitest
// (Playwright, Chromium at 390 px) and their results are recorded here test by test.
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { buildSyntheticWorld, fakeModel, type GateCriterion, gateMarkdown } from "@ae/agent-runner";
import { loadChSicCodes, loadMissionSectors, sectorCodesMissingFromCh } from "@ae/config";
import { listMissions } from "@ae/infra";
import { openSqliteStorage } from "@ae/storage/sqlite";
import { backfillSectorPlace } from "@ae/verification";
import { ROOT } from "./lib.ts";

const { values } = parseArgs({ options: { phase: { type: "string", default: "M0" } } });
if (values.phase?.toUpperCase() !== "M0") throw new Error(`no OS gate for phase ${values.phase}`);

const pass = (ok: boolean): GateCriterion["status"] => (ok ? "passed (synthetic)" : "failed");
const criteria: GateCriterion[] = [];
const notes: string[] = [];
const pct = (a: number, b: number) => (b ? `${((100 * a) / b).toFixed(1)}%` : "n/a");

// ---- 1. Sector and place: 100% of companies get a sector (including "other"), place share reported.
{
  const storage = await openSqliteStorage(":memory:");
  await buildSyntheticWorld(storage, fakeModel(), { count: 2000, seed: 7 });
  const atIngest = await storage.sectorPlace.coverage();
  // Pretend the data predates M0: clear the columns, then backfill with a stop half-way and a resume.
  await storage.driver.run(
    "UPDATE entities SET sector = NULL, place = NULL, place_kind = NULL, sector_map_version = NULL, place_source = NULL",
  );
  const dry = await backfillSectorPlace(storage, { batch: 200, dry: true });
  const first = await backfillSectorPlace(storage, { batch: 200, maxBatches: 2 });
  const rest = await backfillSectorPlace(storage, { batch: 200 });
  const again = await backfillSectorPlace(storage, { batch: 200 });
  const c = rest.coverage;
  criteria.push({
    criterion: "Ingest sets sector and place (synthetic universe)",
    status: pass(atIngest.with_sector === atIngest.total && atIngest.total > 0),
    evidence: `${atIngest.with_sector} of ${atIngest.total} companies have a sector straight after ingest; ${atIngest.with_place} have a place.`,
  });
  criteria.push({
    criterion: "Backfill: 100% of entities have a sector (including other); place share reported",
    status: pass(c.with_sector === c.total && c.total > 0),
    evidence: `${c.with_sector} of ${c.total} (${pct(c.with_sector, c.total)}) have a sector; ${c.with_place} (${pct(c.with_place, c.total)}) have a place. By sector: ${JSON.stringify(c.by_sector)}.`,
  });
  criteria.push({
    criterion: "Backfill is resumable, idempotent, and the dry run writes nothing",
    status: pass(
      dry.processed === c.total &&
        dry.coverage.with_sector === 0 &&
        first.processed === 400 &&
        first.processed + rest.processed === c.total &&
        again.processed === 0,
    ),
    evidence: `dry run counted ${dry.processed} and wrote ${dry.coverage.with_sector}; stopped after ${first.processed}, resumed for ${rest.processed}; a second run found ${again.processed} to do.`,
  });
  // ---- 2. The mission read model runs on the same world (no opportunity is approved there yet).
  const missions = await listMissions({ storage, now: new Date(), includeSynthetic: true });
  criteria.push({
    criterion: "MissionSource lists missions (v4 opportunities + running experiments)",
    status: pass(Array.isArray(missions)),
    evidence: `${missions.length} mission(s) on the synthetic world, as expected before v4 Phase 4 (no approved opportunity, no running experiment). Hand-computed fixtures: packages/infra/src/__tests__/missions.test.ts.`,
  });
}

// ---- 3. The sector map against the Companies House condensed list.
{
  const ch = new Map(loadChSicCodes().codes.map((c) => [c.code, c.description]));
  const missing = sectorCodesMissingFromCh();
  const rows = loadMissionSectors().sectors.map(
    (s) => `${s.label}: ${s.sic.map((c) => `${c} ${ch.get(c) ?? "(NOT ON THE LIST)"}`).join("; ")}`,
  );
  criteria.push({
    criterion: "Every mission-sector SIC code is on the Companies House condensed list",
    status: missing.length === 0 ? "passed" : "failed",
    evidence: `${rows.join(" · ")}. Missing: ${missing.length ? missing.join(", ") : "none"}. List: ${loadChSicCodes().codes.length} codes, retrieved ${loadChSicCodes().retrieved}.`,
  });
}

// ---- 4. Everything else is a test; run them and record each result.
const SUITES: { file: string; criterion: string }[] = [
  {
    file: "packages/storage/src/__tests__/os.test.ts",
    criterion: "Migrations facts 0006 + telemetry 0005 apply and reverse; storage reads",
  },
  {
    file: "packages/storage/src/__tests__/placement.test.ts",
    criterion: "Placement: every table in one store, no cross-store SQL or foreign key",
  },
  {
    file: "packages/config/src/os.test.ts",
    criterion: "Config: sectors, places, steps, tokens (contrast, status cues, 11 px floor)",
  },
  {
    file: "packages/contracts/src/__tests__/missions.test.ts",
    criterion: "Contracts: agent actions (2–3 structured reasons at end) and the mission block",
  },
  {
    file: "packages/infra/src/__tests__/missions.test.ts",
    criterion: "Mission read model on hand-computed fixtures; the live-feed writer's rules",
  },
  {
    file: "packages/verification/src/__tests__/sector-place.test.ts",
    criterion: "Sector/place classifier and backfill",
  },
  {
    file: "apps/api/src/run-state.test.ts",
    criterion:
      "agent_actions written at node start and end by a real graph run (no duplicates on re-delivery)",
  },
  {
    file: "apps/api/src/live.test.ts",
    criterion:
      "/api/live (SSE, Last-Event-ID) and /api/live/recent; forced-failure hook off on the Worker",
  },
  { file: "tests/os-tokens.test.ts", criterion: "Generated CSS and TS tokens are fresh" },
  {
    file: "tests/os-approvals.test.ts",
    criterion: "Approvals: os/ writes only to decide or the engine switches; routing; pill",
  },
  {
    file: "tests/os-shell.test.ts",
    criterion:
      "Browser at 390 px: shell, seeded/empty/simulated-off, live, fallback, forced failure, reduced motion, routes, empty states, manifest, confirms, decisions path",
  },
  {
    file: "tests/mobile-layout.test.ts",
    criterion: "No sideways scroll on any page at 390 and 1440 px (seeded and empty)",
  },
];
const dir = mkdtempSync(join(tmpdir(), "gate-os-"));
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
    { cwd: ROOT, stdio: "pipe", env: { ...process.env, AE_OS_SCREENS: "docs/screens/os-m0" } },
  );
} catch {
  // failures are read from the report below
}
const report = JSON.parse(readFileSync(out, "utf8")) as {
  testResults: {
    name: string;
    assertionResults: { title: string; status: string; ancestorTitles: string[] }[];
  }[];
};
rmSync(dir, { recursive: true, force: true });
for (const s of SUITES) {
  const r = report.testResults.find((t) => t.name.endsWith(s.file));
  const results = r?.assertionResults ?? [];
  const failed = results.filter((a) => a.status !== "passed");
  criteria.push({
    criterion: s.criterion,
    status: r && results.length > 0 && failed.length === 0 ? "passed (synthetic)" : "failed",
    evidence: r
      ? `${s.file}: ${results.length - failed.length}/${results.length} tests passed${failed.length ? `; failed: ${failed.map((f) => f.title).join("; ")}` : ""}`
      : `${s.file}: not run`,
  });
  if (s.file === "tests/os-shell.test.ts")
    for (const a of results)
      notes.push(
        `${a.status === "passed" ? "✓" : "✗"} ${[...a.ancestorTitles, a.title].join(" › ")}`,
      );
}

criteria.push({
  criterion: "Home-screen install on Archie's iPhone behind Cloudflare Access",
  status: "live pending",
  evidence:
    "Manifest, icons and apple-mobile-web-app tags are served and tested; the manifest link sends the Access cookie (crossorigin=use-credentials). Only Archie's device behind Access can confirm the installed icon.",
});
criteria.push({
  criterion: "Sector/place backfill on production data",
  status: "live pending",
  evidence:
    "Runs as the one-off Worker job Archie approves from a decision card (v4 Phase 2 decision; built at the start of v4 Phase 3). Locally: pnpm backfill:sector-place.",
});

const md = gateMarkdown("OS M0", criteria, [
  "Synthetic world (fake Companies House files through the normal pipeline, fake model) and fixtures. Dry-run throughout; nothing sent, charged or deployed.",
  "Browser checks (tests/os-shell.test.ts):",
  ...notes,
]);
writeFileSync(resolve(ROOT, "docs/gates/os-m0.md"), md);
console.log(md);
if (criteria.some((c) => c.status === "failed")) process.exit(1);
