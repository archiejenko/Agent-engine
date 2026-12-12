import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { GateCriterion } from "@ae/agent-runner";
import {
  loadGraphPolicy,
  loadInfraConfig,
  loadMarketPacksConfig,
  loadModelsConfig,
  rawOpportunity1,
} from "@ae/config";
import { exportNodeLibrary } from "@ae/graph";
import { registerOutreachTools, ToolRegistry } from "@ae/infra";
import { compileOpportunity } from "@ae/opportunity";
import { FakeEmailSender } from "@ae/ports";
import { openSqliteStorage } from "@ae/storage/sqlite";

/**
 * v4 Phase 4 gate (brain/build-reports/v4-phase4-plan.md §4). Two kinds of evidence:
 * 1. opportunity #1 compiled here against the LIVE tool registry (the real send_email registration):
 *    its errors, graph hash, autonomy, lane and blocked stages;
 * 2. the named tests behind every check, run with vitest; a check passes only when ALL its tests ran and
 *    passed (a renamed or skipped test fails it, it doesn't vanish).
 */
const FILES = [
  "packages/opportunity/src/__tests__/compile-config.test.ts",
  "packages/opportunity/src/__tests__/lifecycle.test.ts",
  "packages/nodes/src/__tests__/compiled-smoke.test.ts",
  "packages/nodes/src/__tests__/smoke.test.ts",
  "packages/nodes/src/__tests__/smartlead.test.ts",
  "packages/infra/src/__tests__/postmaster.test.ts",
  "apps/api/src/suppress-route.test.ts",
  "apps/api/src/inboxes-route.test.ts",
  "apps/api/src/letters.test.ts",
  "apps/api/src/gates/graph-g1.test.ts",
  "tests/eval-record.test.ts",
  "tests/architecture.test.ts",
];

const CHECKS: { criterion: string; tests: string[] }[] = [
  {
    criterion:
      "1. The config schema refuses each bad config; the compiler is deterministic and refuses an unsigned config for live work",
    tests: [
      "schema: unknown keys, sole traders (no CH match), duplicate price arms, staff range, region",
      "caps: stage caps over the budget, and a daily max over the global daily cap",
      "rules: one that doesn't parse, and one naming a metric we don't compute",
      "no template for the route × channel, a missing or wrong-market pack, an unknown tool",
      "prices null or assumed block distribute only",
      "is deterministic: the same config gives the same config hash and graph hash",
      "an unsigned config is refused for live work; a signature for another version doesn't count",
    ],
  },
  {
    criterion:
      "2. The lifecycle moves on exit rules, kills on kill rules, runs diagnose_failure first, writes assets on every exit; the grammar is never eval'ed",
    tests: [
      "passes the smoke test on its exit rule; the next stage starts",
      "kill rules come first, and the diagnosis table runs before any kill",
      "a failed stage with too little data is extended once",
      "advancing into distribute is blocked while prices aren't set",
      "serve scales on success.scale_when",
      "a rule over a metric that's missing fails closed",
      "classifies each synthetic funnel to its known cause",
      "moves through a stage on its exit rule, and writes assets on the exit",
      "kills on a kill rule after diagnosing; the diagnosis and assets are written",
      "never acts on an opportunity that isn't running",
      "no file in packages/opportunity/src calls eval or new Function",
      "parses the plan's rules and refuses code",
    ],
  },
  {
    criterion:
      "3. Opportunity #1 compiles and passes the graph compiler's rules (lane, no Exa, outreach checks, checker before send); the hand-built sme_outreach path still runs",
    tests: [
      "compiles to a graph that passes every graph compiler rule, at L1 in the open lane",
      "the graph rules still apply: a licensed opportunity can't send",
      "the graph compiler treats write_message as a writer and verify as its checker",
      "graph G1 gate passes",
      "50 touches pass every guardrail end to end",
    ],
  },
  {
    criterion:
      "4. A 50-touch dry-run smoke test through the COMPILED graph passes every guardrail (signed by one card, D1 approval, comply, suppression and cooldown in the graph, nothing live)",
    tests: ["50 touches through the compiled graph pass every guardrail"],
  },
  {
    criterion:
      "5.1 One suppression function from every surface; a dashboard suppression of a queued lead pulls it with no sweep run",
    tests: [
      "a dashboard suppression of a queued lead pulls it with no sweep run",
      "a dashboard suppression of a whole domain or a company pulls every queued lead it covers",
      "on a dry run (kill switch on) it still suppresses, and never calls Smartlead",
      "no code outside suppress() writes the suppression list directly",
      "every surface that suppresses gets the one function",
      "short URL: GET only asks; POST adds the company to the shared suppression list",
    ],
  },
  {
    criterion:
      "5.2 The sweep re-reads every campaign: tracking on or more than one step pauses it and opens one card",
    tests: [
      "tracking switched on behind our back: the sweep pauses the campaign and opens ONE card",
      "a campaign changed to more than one step is paused by the sweep too",
      "a campaign that reads back right is left alone",
      "a dry-run sweep never reads Smartlead",
    ],
  },
  {
    criterion:
      "5.3 Hostile replies count as complaints for the breaker (and are suppressed); a weekly Postmaster card per domain, 0.1% or no answer pauses it",
    tests: [
      "a hostile reply is suppressed AND counted: the complaint breaker pauses the domain's inboxes",
      "a bare STOP is an opt-out and a complaint",
      "a polite opt-out is suppressed but not counted as a complaint",
      "the hostile-reply rules: spam, reported, abuse and a bare stop count; look-alikes don't",
      "opens one card per sending domain per week, never two",
      "0.1% or more pauses every inbox on that domain (and only that domain), with a breaker card",
      "under 0.1% or no data changes nothing",
      "no answer by the deadline pauses the domain (a safe default sends nothing), recorded as defaulted",
      "only Archie's recorded 'resume' on the breaker card resumes the inboxes",
    ],
  },
  {
    criterion:
      "5.4 A real-model eval run is a hard precondition of the first live send (current eval-set hashes only)",
    tests: [
      "the production sender refuses a live send while any eval set lacks a real-model pass; nothing reaches Smartlead",
      "every set needs a pass at its CURRENT hash: a stale or failed run doesn't count",
      "evals/manifest.json and the bundled manifest hold the CURRENT hash of every eval set",
      "the bundled real-model runs are exactly evals/real-model.json",
      "the Worker's sender never overrides the precondition",
    ],
  },
  {
    criterion:
      "5.5 Controls → Inboxes: add inboxes, see Smartlead accounts (4 fields only), link by same address, effective limit is the lower; audited",
    tests: [
      "adds an inbox, lists Smartlead's accounts (ids, addresses, limits only) and links it; audited",
      "an unlinked inbox's effective limit is 0 (it sends nothing)",
      "refuses a link to an account with a different address, or one already linked elsewhere",
      "without a Smartlead key, the page says so and nothing can be linked",
    ],
  },
  {
    criterion: "Safety layer: every safety path has an owner (CODEOWNERS)",
    tests: ["every safety path has an owner"],
  },
];

export async function runV4Phase4Gate(root: string): Promise<{ criteria: GateCriterion[] }> {
  const criteria: GateCriterion[] = [];

  // Opportunity #1 against the live tool registry (send_email as it's really registered).
  const storage = await openSqliteStorage(":memory:");
  const cfg = loadInfraConfig();
  const tools = new ToolRegistry(storage, cfg);
  registerOutreachTools(tools, { storage, cfg, email: new FakeEmailSender() });
  const policy = loadGraphPolicy();
  const library = await exportNodeLibrary({
    tools: tools.list(),
    models: loadModelsConfig(),
    playbooks: [],
    policy,
  });
  const r = await compileOpportunity(rawOpportunity1(), {
    library,
    policy,
    infra: cfg,
    packs: loadMarketPacksConfig(),
    purpose: "dry_run",
  });
  const again = await compileOpportunity(rawOpportunity1(), {
    library,
    policy,
    infra: cfg,
    packs: loadMarketPacksConfig(),
    purpose: "dry_run",
  });
  const unsigned = await compileOpportunity(rawOpportunity1(), {
    library,
    policy,
    infra: cfg,
    packs: loadMarketPacksConfig(),
    purpose: "live",
  });
  criteria.push({
    criterion:
      "3. Opportunity #1 (opp_uk_gm_website_retainer_email v1) compiles against the live tool registry",
    status:
      r.ok &&
      again.compiled?.contentHash === r.compiled?.contentHash &&
      unsigned.errors.some((e) => e.rule === "unsigned")
        ? "passed"
        : "failed",
    evidence: r.ok
      ? `config hash ${r.config_hash?.slice(0, 16)}…; graph hash ${r.compiled?.contentHash.slice(0, 16)}… (same on a second compile); ${r.spec?.nodes.length} nodes (${r.spec?.nodes.map((n) => n.id).join(" → ")}); lane ${r.compiled?.lane}; autonomy ${r.compiled?.autonomy}; worst case £${r.compiled?.worstCaseCostGbp.toFixed(4)} per company; blocked until Archie sets prices: ${Object.keys(r.blocked_stages).join(", ")}; live compile without a signature refused (${unsigned.errors.find((e) => e.rule === "unsigned")?.message})`
      : r.errors.map((e) => `${e.rule} ${e.path}: ${e.message}`).join("; "),
  });

  const out = join(mkdtempSync(join(tmpdir(), "ae-gate-v4p4-")), "results.json");
  try {
    execFileSync(
      "pnpm",
      ["exec", "vitest", "run", ...FILES, "--reporter=json", `--outputFile=${out}`],
      { cwd: root, stdio: "pipe" },
    );
  } catch {
    // Failures are reported per check below.
  }
  const json = JSON.parse(readFileSync(out, "utf8")) as {
    testResults: { assertionResults: { fullName: string; status: string }[] }[];
  };
  const results = json.testResults.flatMap((f) => f.assertionResults);
  for (const c of CHECKS) {
    let ok = true;
    const lines: string[] = [];
    for (const t of c.tests) {
      const hits = results.filter((x) => x.fullName.includes(t));
      const passed = hits.filter((h) => h.status === "passed").length;
      if (hits.length === 0 || passed !== hits.length) ok = false;
      lines.push(`"${t}": ${passed}/${hits.length} passed`);
    }
    criteria.push({
      criterion: c.criterion,
      status: ok ? "passed" : "failed",
      evidence: lines.join("; "),
    });
  }
  return { criteria };
}
