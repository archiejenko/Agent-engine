// Agent Engine OS gates (brain/build-reports/os-missions-plan.md §9).
//   pnpm gate:os --phase M0        → docs/gates/os-m0.md
//   pnpm gate:os --phase M0b       → docs/gates/os-m0b.md (country-aware sector and place; the UK
//                                    parity test runs first and the gate stops if it fails)
// Synthetic data, fixtures and fakes only; nothing external happens. The browser checks run through
// vitest (Playwright, Chromium at 390 px) and their results are recorded here test by test.
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { buildSyntheticWorld, fakeModel, type GateCriterion, gateMarkdown } from "@ae/agent-runner";
import {
  loadChSicCodes,
  loadMissionSectors,
  loadNaics2022,
  loadUsPlaces,
  sectorCodesMissingFromCh,
  sectorCodesMissingFromNaics,
} from "@ae/config";
import { naics2022 } from "@ae/contracts";
import { listMissions } from "@ae/infra";
import { openSqliteStorage } from "@ae/storage/sqlite";
import { backfillSectorPlace, type UsInputs } from "@ae/verification";
import { ROOT } from "./lib.ts";

const { values } = parseArgs({ options: { phase: { type: "string", default: "M0" } } });
const PHASE = (values.phase ?? "M0").toUpperCase();
if (PHASE !== "M0" && PHASE !== "M0B") throw new Error(`no OS gate for phase ${values.phase}`);
const OUT = PHASE === "M0B" ? "os-m0b" : "os-m0";
const TITLE = PHASE === "M0B" ? "OS M0b" : "OS M0";

const pass = (ok: boolean): GateCriterion["status"] => (ok ? "passed (synthetic)" : "failed");
const criteria: GateCriterion[] = [];
const notes: string[] = [];
const pct = (a: number, b: number) => (b ? `${((100 * a) / b).toFixed(1)}%` : "n/a");

interface VitestReport {
  testResults: {
    name: string;
    assertionResults: { title: string; status: string; ancestorTitles: string[] }[];
  }[];
}

/** Runs vitest on these files and returns its JSON report (failures are in the report). */
function vitest(files: string[], extra: string[] = []): VitestReport {
  const dir = mkdtempSync(join(tmpdir(), "gate-os-"));
  const out = join(dir, "vitest.json");
  try {
    execFileSync(
      "pnpm",
      ["exec", "vitest", "run", ...files, ...extra, "--reporter=json", `--outputFile=${out}`],
      { cwd: ROOT, stdio: "pipe", env: { ...process.env, AE_OS_SCREENS: "docs/screens/os-m0" } },
    );
  } catch {
    // failures are read from the report
  }
  const r = JSON.parse(readFileSync(out, "utf8")) as VitestReport;
  rmSync(dir, { recursive: true, force: true });
  return r;
}

function finish(): never {
  const md = gateMarkdown(TITLE, criteria, [
    "Synthetic world (fake Companies House files through the normal pipeline, fake model), US fixtures and committed Census files. Dry-run throughout; nothing sent, charged or deployed.",
    ...(notes.length ? ["Browser checks (tests/os-shell.test.ts):", ...notes] : []),
  ]);
  writeFileSync(resolve(ROOT, `docs/gates/${OUT}.md`), md);
  console.log(md);
  process.exit(criteria.some((c) => c.status === "failed") ? 1 : 0);
}

// ---- 0. M0b: UK parity with M0 first. If it fails, the gate stops here.
if (PHASE === "M0B") {
  const r = vitest(["tests/os-country.test.ts"], ["-t", "UK parity"]);
  const a = r.testResults
    .flatMap((t) => t.assertionResults)
    .find((x) => x.ancestorTitles.some((t) => t.startsWith("UK parity")));
  const ok = a?.status === "passed";
  criteria.push({
    criterion: "UK parity with M0: every company keeps its M0 sector and place (runs first)",
    status: ok ? "passed (synthetic)" : "failed",
    evidence: `tests/os-country.test.ts › UK parity: ${a?.status ?? "not run"} (2,000-row synthetic Companies House world; M0's rule written out independently in the test).`,
  });
  if (!ok) {
    notes.push("Stopped: UK parity must pass before the rest of the gate runs.");
    finish();
  }
}

// ---- 1. Sector and place: 100% of businesses get a sector, place share reported.
{
  const storage = await openSqliteStorage(":memory:");
  await buildSyntheticWorld(storage, fakeModel(), { count: 2000, seed: 7 });
  const atIngest = await storage.sectorPlace.coverage();
  // Pretend the data predates M0: clear the columns, then backfill with a stop half-way and a resume.
  await storage.driver.run(
    "UPDATE businesses SET sector = NULL, sector_source = NULL, sector_lane = NULL, sector_map_version = NULL, place = NULL, place_kind = NULL, place_code = NULL, place_source = NULL, place_approximate = 0",
  );
  const dry = await backfillSectorPlace(storage, { batch: 200, dry: true });
  const first = await backfillSectorPlace(storage, { batch: 200, maxBatches: 2 });
  const rest = await backfillSectorPlace(storage, { batch: 200 });
  const again = await backfillSectorPlace(storage, { batch: 200 });
  const c = rest.coverage;
  criteria.push({
    criterion: "Ingest sets sector and place (synthetic UK universe)",
    status: pass(atIngest.with_sector === atIngest.total && atIngest.total > 0),
    evidence: `${atIngest.with_sector} of ${atIngest.total} businesses have a sector straight after ingest; ${atIngest.with_place} have a place.`,
  });
  criteria.push({
    criterion:
      "Backfill: 100% of businesses have a sector (a mission sector, other or unclassified); place share reported",
    status: pass(c.with_sector === c.total && c.total > 0),
    evidence: `${c.with_sector} of ${c.total} (${pct(c.with_sector, c.total)}) have a sector (${c.unclassified} unclassified); ${c.with_place} (${pct(c.with_place, c.total)}) have a place. By sector: ${JSON.stringify(c.by_sector)}.`,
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
    evidence: `${missions.length} mission(s) on the synthetic world, as expected before v4 Phase 4 (no approved opportunity, no running experiment). Hand-computed fixtures, UK and US: packages/infra/src/__tests__/missions.test.ts.`,
  });
}

// ---- 3. The sector map against the official lists (Companies House SIC 2007, Census NAICS 2022).
{
  const ch = new Map(loadChSicCodes().codes.map((c) => [c.code, c.description]));
  const naics = new Map(loadNaics2022().codes.map((c) => [c.code, c.title]));
  const missing = [...sectorCodesMissingFromCh(), ...sectorCodesMissingFromNaics()];
  const rows = loadMissionSectors().sectors.map(
    (s) =>
      `${s.label}: ${s.codes
        .map((g) =>
          g.codes
            .map(
              (c) =>
                `${g.system.toUpperCase()} ${g.version} ${c} ${(g.system === "sic" ? ch.get(c) : naics.get(c)) ?? "(NOT ON THE LIST)"}`,
            )
            .join("; "),
        )
        .join("; ")}`,
  );
  criteria.push({
    criterion:
      "Every mission-sector code is on its official list (Companies House SIC 2007, Census NAICS 2022)",
    status: missing.length === 0 ? "passed" : "failed",
    evidence: `${rows.join(" · ")}. Missing: ${missing.length ? missing.join(", ") : "none"}. Lists: ${loadChSicCodes().codes.length} SIC codes (retrieved ${loadChSicCodes().retrieved}); ${loadNaics2022().codes.length} NAICS 2022 codes (retrieved ${loadNaics2022().retrieved}).`,
  });
}

// ---- 3b. M0b: US businesses through the same backfill, on fixtures (no US source is connected yet).
if (PHASE === "M0B") {
  const storage = await openSqliteStorage(":memory:");
  const biz = (id: string) => ({
    business_id: `us-fl:${id}`,
    name: id,
    name_normalised: id.toLowerCase(),
    market: "US" as const,
    region: "FL" as const,
    status: "active",
    company_type: null,
    industry_code: null,
    size_band: null,
    primary_domain: null,
    merged_into: null,
    source_run_id: null,
  });
  const approxZip =
    Object.entries(loadUsPlaces().zcta).find(([, v]) => v.approximate)?.[0] ?? "00000";
  const fixtures: Record<string, UsInputs> = {
    "us-fl:DENT": { codes: [naics2022("621210")], zip: "33101", lane: "open" },
    "us-fl:CAFE": { codes: [naics2022("722515")], zip: "32801", lane: "open" },
    "us-fl:REST": { codes: [naics2022("722511")], zip: "33199", lane: "open" },
    "us-fl:BOUND": { codes: [naics2022("238220")], zip: approxZip, lane: "open" },
  };
  await storage.vault.businesses.putMany([
    ...Object.keys(fixtures).map((k) => biz(k.slice(6))),
    biz("NONE"),
  ]);
  const r = await backfillSectorPlace(storage, {
    market: "US",
    usInputs: async (ids) =>
      new Map(ids.filter((i) => fixtures[i]).map((i) => [i, fixtures[i] as UsInputs])),
  });
  const [dent, cafe, rest, bound, none] = await Promise.all(
    ["DENT", "CAFE", "REST", "BOUND", "NONE"].map((x) => storage.sectorPlace.get(`us-fl:${x}`)),
  );
  const ok =
    dent?.sector === "dental" &&
    dent.sector_source === "naics:2022:621210" &&
    dent.place_code === "12086" &&
    cafe?.sector === "cafes" &&
    rest?.sector === "other" &&
    rest.place === null &&
    bound?.approximate === true &&
    none?.sector === "unclassified" &&
    none.place === null;
  criteria.push({
    criterion:
      "US (fixtures): NAICS 2022 sector with its version; county by 5-digit FIPS via ZCTA; approximate flag; unclassified vs other",
    status: pass(ok),
    evidence: `dentist → ${dent?.sector} (${dent?.sector_source}), ${dent?.place} ${dent?.place_code}; coffee bar → ${cafe?.sector}; full-service restaurant → ${rest?.sector}, ZIP 33199 has no ZCTA → no place (${rest?.place_source}); ZIP ${approxZip} crosses county lines → ${bound?.place} ${bound?.place_code}, approximate=${bound?.approximate}; no US source → ${none?.sector}, no place. Coverage: ${JSON.stringify(r.coverage)}.`,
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
    criterion: "Config: sectors (SIC + NAICS), places (UK + US), steps, tokens",
  },
  {
    file: "packages/contracts/src/__tests__/missions.test.ts",
    criterion: "Contracts: agent actions, versioned industry codes, the mission block",
  },
  {
    file: "packages/infra/src/__tests__/missions.test.ts",
    criterion: "Mission read model on hand-computed fixtures (UK and US); the live-feed writer",
  },
  {
    file: "packages/verification/src/__tests__/sector-place.test.ts",
    criterion: "Sector/place classifier and backfill, both markets",
  },
  {
    file: "packages/verification/src/__tests__/pipeline.e2e.test.ts",
    criterion: "Ingest classifies every Companies House company in the same step",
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
  ...(PHASE === "M0B"
    ? [
        {
          file: "tests/os-country.test.ts",
          criterion:
            "Country-aware: UK parity, the lane rule (x402 and reports never read sector), Census fixtures hashed with source and date",
        },
      ]
    : []),
];
const report = vitest(SUITES.map((x) => x.file));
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
    "Runs as the one-off Worker job Archie approves from a decision card (v4 Phase 3, next). Locally: pnpm backfill:sector-place.",
});
if (PHASE === "M0B")
  criteria.push({
    criterion: "US sector and place on real US businesses",
    status: "live pending",
    evidence:
      "No US business exists until v4 Phase 6 (Florida pack). Its sources (NPPES, SAM.gov, websites) plug in through the UsInputSource interface; until then US businesses are unclassified with no place.",
  });
finish();
