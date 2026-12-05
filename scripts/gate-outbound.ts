import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { type GateCriterion, gateMarkdown } from "@ae/agent-runner";
import { ROOT } from "./lib.ts";

/**
 * Outbound overhaul gates (PLAN-outbound.md §11): `pnpm gate:outbound --phase N` runs the test files
 * behind phase N's checks and writes docs/gates/outbound-phase-N-checks.md (the phase report,
 * docs/gates/outbound-phase-N.md, links to it). A check passes only when every named test ran and
 * passed: a renamed or skipped test fails the check.
 */
const { values } = parseArgs({ options: { phase: { type: "string", default: "1" } } });

interface Check {
  criterion: string;
  /** Substrings of full test names; each must match at least one test, and every match must pass. */
  tests: string[];
}

const GATES: Record<string, { files: string[]; checks: Check[]; notes: string[] }> = {
  "1": {
    files: [
      "packages/storage/src/__tests__/placement.test.ts",
      "packages/storage/src/__tests__/outbound.test.ts",
      "packages/contracts/src/__tests__/outbound.test.ts",
      "packages/config/src/offers.test.ts",
      "packages/infra/src/__tests__/integrations-outbound.test.ts",
      "packages/ports/src/gemini-outbound.test.ts",
      "apps/api/src/crm-business-id.test.ts",
      "tests/architecture.test.ts",
    ],
    checks: [
      {
        criterion:
          "Migrations core 0040–0044, facts 0007, telemetry 0006 run up, down and up again; every table in one store",
        tests: [
          "the split migration runs up, down and up again",
          "every table is in exactly one store",
          "no foreign key crosses a store",
          "the append-only triggers still refuse UPDATE and DELETE",
        ],
      },
      {
        criterion: "The lead-burn ledger is append-only; an allocation needs an approval id",
        tests: [
          "allocation_events is append-only",
          "a campaign allocation with an empty approval id",
          "an allocation without an approval id",
        ],
      },
      {
        criterion:
          "Contracts: deterministic cell ids, origin is never a lane, business origins one per origin",
        tests: [
          "cell ids are deterministic",
          "passes: a well-formed cell",
          "a cell id that doesn't match its parts",
          "origin is never a lane word",
          "business origins: one row per origin",
        ],
      },
      {
        criterion:
          "Offers (D6): web_build only is fulfilment-ready; rank only for marketing and reputation",
        tests: [
          "the shipped config loads; web_build is the only fulfilment-ready offer",
          "a duplicate offer",
        ],
      },
      {
        criterion: "Config refuses a paid tool without max_cost_gbp (and other unsafe tool shapes)",
        tests: [
          "every spending tool has max_cost_gbp and a provider cap",
          "a paid tool without max_cost_gbp is refused",
          "a header cap on a server with no cap header",
          "a server that can't be pinned must say why",
          "a caller-visible header that our code sets",
        ],
      },
      {
        criterion:
          "Each new paid tool is effect-recorded: a crash after the call never calls or charges twice",
        tests: [
          "each paid tool is effect-recorded",
          "over treg's cap (402 route_max_cost) is refused",
        ],
      },
      {
        criterion:
          "treg through the registry: dry run is free and offline, args refused before the network, status never cached, pins enforced",
        tests: [
          "dry run (kill switch on): no network, no key, £0",
          "maps_scrape_start: body = caller args + fixed args",
          "refuses before the network",
          "people_email_find: domain match strict",
          "maps_scrape_status is never served from the cache",
          "an unpinned treg tool runs dry only",
        ],
      },
      {
        criterion:
          "The NeverBounce key never reaches a URL we keep, a log, an effect or a cost event (planted-key scrub)",
        tests: [
          "the fake sees the key as a secret query NAME only",
          "a refusal that echoes the key and a network error that names the URL never leak it",
        ],
      },
      {
        criterion: "Node cost on fakes is within 1.5x of the plan's estimate",
        tests: ["node cost on fakes is within 1.5x"],
      },
      {
        criterion: "Gemini (D3) behind ModelClient: grounding and Batch; Claude refuses grounding",
        tests: [
          "grounding tools are sent with the generateContent names",
          "Claude refuses a grounded request",
          "submits inline requests keyed by custom id",
        ],
      },
      {
        criterion:
          "CRM on business_id: a us-fl business shows at stage mapped; old CH-number links still work",
        tests: [
          "a mapped US business is listed at stage mapped",
          "old CH-number links and gb-ch ids both open the UK company",
          "a malformed id is refused with 400",
        ],
      },
      {
        criterion: "Architecture: agents can't change the safety layer; keys read in one place",
        tests: [
          "agent-facing code never writes kill switches",
          "every safety path has an owner",
          "only packages/infra/src/keys.ts calls KeyStore.reveal",
        ],
      },
    ],
    notes: [
      "Fakes only: £0 external spend. treg, NeverBounce and Gemini fixtures are shaped from each provider's docs (read first-hand 2026-12-05), not recorded from live calls.",
      "The new treg and NeverBounce tools ship unpinned (NeverBounce publishes no schema, so it is exempt with a note), so they run dry only until Archie pins them in Phase 8.",
    ],
  },
  "2": {
    files: [
      "packages/nodes/src/__tests__/map-cell.test.ts",
      "packages/nodes/src/__tests__/evals.test.ts",
      "packages/nodes/src/__tests__/nodes.test.ts",
      "packages/storage/src/__tests__/outbound.test.ts",
      "packages/storage/src/__tests__/placement.test.ts",
      "packages/graph/src/__tests__/compiler.test.ts",
      "packages/graph/src/__tests__/nodes.test.ts",
      "packages/infra/src/__tests__/integrations-outbound.test.ts",
      "apps/api/src/map-routes.test.ts",
      "apps/api/src/map-cells-job.test.ts",
      "tests/os-country.test.ts",
      "tests/mobile-layout.test.ts",
      "tests/architecture.test.ts",
    ],
    checks: [
      {
        criterion:
          "Strict Maps parser: review text, owner names and free-mail addresses never kept; schema drift refused",
        tests: [
          "keeps the known columns; drops review text, owner names and free-mail addresses",
          "a file missing a column we rely on is refused as schema drift",
          "map_cell turns a drifted file into a failed run",
        ],
      },
      {
        criterion:
          "Mapping budget £50: the cell that would pass it is refused before any paid call",
        tests: [
          "the cell that would take spend past £50 is refused before any paid call",
          "with £1.50 left exactly, the cell runs",
          "a job in flight holds its cap against the budget",
          "runMarketMap stops at the budget",
          "the mapping budget counts settled spend and the cap of jobs in flight",
        ],
      },
      {
        criterion:
          "£1.50 per-cell cap goes to treg as the provider hold; total_limit is what it pays for",
        tests: ["the cap goes to the provider as its hold"],
      },
      {
        criterion:
          "map_cell calls only its four mapping tools (no people finder, NeverBounce, report or model); the compiler refuses a mapping graph with anything else",
        tests: [
          "the registry refuses people finder, NeverBounce and report tools for the mapping step",
          "a full run calls only the mapping tools, and no model port exists",
          "rule mapping: rejects a mapping graph that also runs a researcher",
          "rule mapping: passes a graph that only maps a cell",
          "the deterministic node files import no model code",
        ],
      },
      {
        criterion: "Rule 17: a crash after start replays the recorded job, never a second one",
        tests: [
          "resuming the same task replays the recorded job and finishes it",
          "a second run of a finished task is refused",
        ],
      },
      {
        criterion: "Re-map deltas become signals (new business, lost website, rating change)",
        tests: [
          "a new business, a lost website and a rating move of 0.3+ each raise one signal",
          "a cell's first mapping raises no new_business signals",
          "re-mapping the cell a month later writes the deltas as signals",
        ],
      },
      {
        criterion: "Aggregation, heatmap numbers and lead burn match hand-computed fixtures",
        tests: [
          "densities, shares and offer fit",
          "a US cell never reports Companies House reachability",
          "mapped → approved → contacted → cooling / opted out / never contacted",
          "every node eval set passes in the sandbox setup",
          "a cell's detail has registry vs Maps, densities, margins (assumed) and burn",
        ],
      },
      {
        criterion:
          "Registry counts: Companies House × LAD, Census CBP × county (committed file, hash-checked)",
        tests: [
          "UK counts come from the companies we hold; US from the committed CBP file",
          "a dissolved company isn't counted",
          "every committed file matches its manifest hash",
        ],
      },
      {
        criterion:
          "Cost on fakes ≤ 1.5 × the catalogue estimate (£0.30) after settlement; no key stored",
        tests: [
          "the hold is settled down to email rows",
          "no key value lands in anything map_cell stored",
          "node cost on fakes is within 1.5x",
        ],
      },
      {
        criterion: "Migration facts 0008 up/down; cell_members in one store; storage rules",
        tests: [
          "the split migration runs up, down and up again",
          "every table is in exactly one store",
          "no foreign key crosses a store",
          "redefining a cell keeps its counts",
          "a postcode held under two LADs gets no answer",
        ],
      },
      {
        criterion:
          "The mapper job spends nothing with the kill switch on or the Maps source unconnected; Map page at 390 px with no sideways scroll",
        tests: [
          "the cron enqueues it; it defines the pilot cells with registry counts",
          "with the kill switch off but the Maps source unconnected, nothing is spent",
          "a simulated mapping is hidden unless asked for",
          "seeded data at 390px",
          "empty database at 390px",
        ],
      },
    ],
    notes: [
      "Fakes only: £0 external spend. The Maps files are hand-written; the treg responses are the Phase 1 fixtures.",
      "Expected margins use ASSUMED reply and close rates (rule 23) and are labelled assumed on every view.",
    ],
  },
};

const gate = GATES[values.phase as string];
if (!gate) throw new Error(`no outbound gate for phase ${values.phase}`);

const out = join(mkdtempSync(join(tmpdir(), "ae-gate-out-")), "results.json");
try {
  execFileSync(
    "pnpm",
    ["exec", "vitest", "run", ...gate.files, "--reporter=json", `--outputFile=${out}`],
    { cwd: ROOT, stdio: "pipe" },
  );
} catch {
  // Failures are reported per check below.
}
const json = JSON.parse(readFileSync(out, "utf8")) as {
  testResults: { assertionResults: { fullName: string; status: string }[] }[];
};
const results = json.testResults.flatMap((f) => f.assertionResults);

const criteria: GateCriterion[] = gate.checks.map((c) => {
  const lines: string[] = [];
  let ok = true;
  for (const t of c.tests) {
    const hits = results.filter((r) => r.fullName.includes(t));
    const passed = hits.filter((h) => h.status === "passed").length;
    if (hits.length === 0 || passed !== hits.length) ok = false;
    lines.push(`"${t}": ${passed}/${hits.length} passed`);
  }
  return { criterion: c.criterion, status: ok ? "passed" : "failed", evidence: lines.join("; ") };
});

const md = gateMarkdown(`outbound-phase-${values.phase}`, criteria, gate.notes);
writeFileSync(resolve(ROOT, `docs/gates/outbound-phase-${values.phase}-checks.md`), md);
console.log(md);
if (criteria.some((c) => c.status === "failed")) process.exit(1);
