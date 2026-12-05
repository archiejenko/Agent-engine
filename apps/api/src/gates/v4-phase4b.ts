import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { GateCriterion } from "@ae/agent-runner";
import { loadGraphPolicy } from "@ae/config";

/**
 * v4 Phase 4b gate (brain/build-reports/v4-phase4b.md): compiled opportunity graphs hosted on the
 * `graph_run` workflow (Cloudflare's GraphRunWorkflow), the opportunity draft card, and Archie's two
 * Phase 4 approval items (footer wording; sales linked before `distribute`). Evidence is the named tests
 * behind every check, run with vitest; a check passes only when ALL its tests ran and passed.
 */
const FILES = [
  "apps/api/src/opportunity-runtime.test.ts",
  "packages/nodes/src/__tests__/footer.test.ts",
  "packages/nodes/src/__tests__/compiled-smoke.test.ts",
  "packages/opportunity/src/__tests__/compile-config.test.ts",
  "packages/opportunity/src/__tests__/lifecycle.test.ts",
  "apps/api/src/run-state.test.ts",
  "tests/worker-bundle.test.ts",
  "tests/architecture.test.ts",
];

const CHECKS: { criterion: string; tests: string[] }[] = [
  {
    criterion:
      "1. Footer (Archie): the email footer and Smartlead's unsubscribe text carry the new wording and both pass the UK pack's opt-out rule; the pack's patterns are unchanged (uk.opt_out v2 only normalises quote marks, approved in Phase 4c)",
    tests: [
      // Renamed when Archie approved uk.opt_out v2 (quote normalisation, Phase 4c).
      "uk.opt_out v2: the patterns are unchanged and quote normalisation is the only change",
      "the footer and the Smartlead text carry Archie's wording",
      "an email with the real footer passes every UK comply rule",
      "the Smartlead unsubscribe text passes the UK opt-out rule on its own",
      "50 touches through the compiled graph pass every guardrail",
    ],
  },
  {
    criterion:
      "2. Sales linked (Archie, hard precondition): no opportunity enters distribute, serve or scale until its sales are linked: the compiler, decide() and the lifecycle's write path all refuse, and so does starting a touch",
    tests: [
      "sales not linked blocks distribute and serve, with or without prices; linked, it compiles",
      "prices null or assumed block distribute only",
      "sales not linked: distribute is blocked even with prices set, and serve never scales",
      "hard precondition: no opportunity enters distribute until its sales are linked",
      "refused at distribute while sales aren't linked",
    ],
  },
  {
    criterion:
      "3. A touch of the signed opportunity runs on the graph_run workflow: batched nodes sleep and resume, the run waits at ONE opportunity_draft card showing the exact email, and sends only after Archie approves on it",
    tests: [
      "refuses to start a touch until the config is signed and running",
      "runs a touch to the draft card, then sends only after Archie approves on it",
      "no verified role address → refused before anything starts",
    ],
  },
  {
    criterion:
      "4. The first 50 sends run through the hosted graph: approved leads become touches (cohort and EV gate kept), one card each, approved one by one, 50 dry-run sends with a comply row each",
    tests: [
      "intake routes email leads through the compiled graph, keeping the cohort and EV gate",
      "50 touches through the hosted graph: one card each, approved one by one, 50 dry-run sends",
    ],
  },
  {
    criterion:
      "5. Nothing is sent without Archie's own approval: reject and a defaulted card send nothing (defaulted isn't recorded as his), an edit is re-checked by comply, a kill switch pauses the run",
    tests: [
      "reject sends nothing; a defaulted card sends nothing and isn't recorded as Archie's",
      "an edit is sent only if comply still allows it",
      "an edit that comply blocks is never sent",
      "a kill switch on the playbook pauses the run before its next node; nothing is sent",
    ],
  },
  {
    criterion:
      "6. No repeated or lost sends: a replayed workflow or a second start sends nothing more; drafts approved faster than the send limit wait and are sent; a batch that never answers fails with nothing sent",
    tests: [
      "runs a touch to the draft card, then sends only after Archie approves on it",
      "approving drafts faster than send_email's per-minute limit loses none",
      "the run sleeps and checks up to the policy's rounds, then fails with nothing sent",
      "a finished run is archived, its run store emptied, and a re-delivered job does nothing",
    ],
  },
  {
    criterion:
      "7. On Workers, a decision made in the dashboard API reaches the waiting graph run on the runner's next tick (fixed: it used to go to the old runner)",
    tests: [
      "on Workers (no runner in the API), a decision reaches the waiting run on the next tick",
    ],
  },
  {
    criterion:
      "8. The Worker bundle builds and boots with the hosting code (Wrangler dry-run deploy, run in workerd)",
    tests: [
      "refuses /api requests when Access is not configured (fails closed)",
      "serves the x402 challenge through the official middleware (workerd, nodejs_compat)",
    ],
  },
  {
    criterion: "Safety layer: every safety path has an owner (CODEOWNERS)",
    tests: ["every safety path has an owner"],
  },
];

export async function runV4Phase4bGate(root: string): Promise<{ criteria: GateCriterion[] }> {
  const criteria: GateCriterion[] = [];
  const p = loadGraphPolicy().runtime;
  criteria.push({
    criterion: "Policy: how long hosted runs wait (graph-policy.json → runtime)",
    status:
      p.batch_wait_s > 0 && p.batch_wait_max_rounds > 0 && p.rate_limit_wait_max_rounds > 0
        ? "passed"
        : "failed",
    evidence: `a batched node sleeps ${p.batch_wait_s / 60} min between checks, at most ${p.batch_wait_max_rounds} checks (${(p.batch_wait_s * p.batch_wait_max_rounds) / 3600} h), then fails with nothing sent; a rate-limited send waits 1 min, at most ${p.rate_limit_wait_max_rounds} times; an unanswered draft card defaults (rejects, nothing sent) after 6 days, before the run's ${p.approval_timeout_days}-day approval timeout`,
  });

  const out = join(mkdtempSync(join(tmpdir(), "ae-gate-v4p4b-")), "results.json");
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
