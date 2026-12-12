import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { GateCriterion } from "@ae/agent-runner";
import { runAllNodeEvals } from "@ae/nodes/evals";
import { openSqliteStorage } from "@ae/storage/sqlite";

/**
 * v4 Phase 3 gate (brain/build-reports/v4-phase3-plan.md §3). Two kinds of evidence:
 * 1. every node's eval set, run here in the sandbox setup, one line per node (metric, threshold, cost
 *    per run against 1.5× the contract's estimate);
 * 2. the named tests behind every other check, run with vitest; a check passes only when ALL its tests
 *    ran and passed (a renamed or skipped test fails it, it doesn't vanish).
 */
const FILES = [
  "packages/graph/src/__tests__/nodes.test.ts",
  "packages/nodes/src/__tests__/nodes.test.ts",
  "packages/nodes/src/__tests__/smartlead.test.ts",
  "packages/nodes/src/__tests__/smoke.test.ts",
  "packages/infra/src/__tests__/model-jobs.test.ts",
  "packages/infra/src/__tests__/backfill.test.ts",
  "packages/ports/src/anthropic-batch.test.ts",
  "apps/api/src/x402-paid-lane.test.ts",
  "tests/architecture.test.ts",
  "tests/structured-output.test.ts",
];

const CHECKS: { criterion: string; tests: string[] }[] = [
  {
    criterion:
      "1. Every node has a contract and an eval set; a graph naming an unknown or eval-less node is refused",
    tests: [
      "has the plan's nodes, each with a contract",
      "no node is missing",
      "every catalogued node's eval set is checked in",
      "a graph naming a catalogued node compiles",
      "a graph naming an unknown node is refused",
      "a node without an eval set is refused",
    ],
  },
  {
    criterion: "4. Deterministic nodes can't reach the model port (static and runtime)",
    tests: [
      "the deterministic nodes are exactly",
      "the deterministic node files import no model code",
      "running every deterministic node queues no model job and calls no model",
    ],
  },
  {
    criterion:
      "5. Every non-urgent model call goes through the Batch API with prompt caching; a batched result is never paid twice",
    tests: [
      "only handle_reply is real-time",
      "brief waits on a model job",
      "submits every item to messages/batches with the system block cached for 1h and no fallbacks",
      "untrusted content is never inside the cached block",
      "one attempt is one paid call",
      "many nodes' calls go out as ONE batch",
      "custom ids follow the Batch API's rule",
      "batch halves everything",
      "every json_schema sent anywhere is one of the checked schemas",
    ],
  },
  {
    criterion:
      "6. send: never sends the same touch twice (rule 17); suppression re-checked at send time",
    tests: [
      "sends once (dry run under the kill switch) and a retry never sends again",
      "an address suppressed after comply ran is refused at send time",
    ],
  },
  {
    criterion:
      "7. Exa facts are paid_own_use and never reach an x402 response; open work can't use Exa (opportunity #1 stays open)",
    tests: [
      "an Exa enrichment in paid_own_use work writes paid_own_use claims; the x402 caller can't read them",
      "open work can't enrich from Exa at all",
      "an open-lane graph that names an Exa tool is refused",
      "every step of the scenario holds",
    ],
  },
  {
    criterion:
      "8a. Smartlead: a lead queued then suppressed (or unsubscribed) never sends; a suppression made elsewhere is swept; a failed pull pauses the campaign with one card",
    tests: [
      "a lead queued, then suppressed (opt-out), never sends",
      "a LEAD_UNSUBSCRIBED webhook pulls the queued lead too",
      "is caught by the sweep before Smartlead sends",
      "when delete AND pause fail, the campaign is paused, ONE card opens, and nothing sends",
      "a lead NOT covered by the suppression still sends",
    ],
  },
  {
    criterion:
      "8b. Smartlead: tracking off and one step only (config and read-back); open and click events never subscribed",
    tests: [
      "the shipped template loads with both DONT_TRACK flags and one step",
      "a two-step sequence or tracking left on is refused",
      "the first send sets up the inbox's campaign, and it reads back right",
      "a campaign whose tracking doesn't read back off is refused",
      "a campaign changed to two steps behind our back is refused on read-back",
      "open and click events are never subscribed",
    ],
  },
  {
    criterion:
      "8c. Smartlead webhooks: a replay is ignored, a forged or stale delivery is refused; bounces trip the inbox breaker; replies reach the existing inbox processing",
    tests: [
      "a replay (same webhook-id) is ignored",
      "a forged signature and a stale timestamp are refused",
      "the signature check matches the Standard Webhooks scheme",
      "more than 5 hard bounces from one inbox in an hour pause that inbox",
      "a reply webhook stops the thread's follow-ups",
    ],
  },
  {
    criterion:
      "8d. Smartlead sending: dry run never touches it; no repeat; our checks run first; the inbox limit is the lower of ours and Smartlead's",
    tests: [
      "dry run never builds the client or touches Smartlead",
      "the same task and arguments never queue twice",
      "a suppressed address is refused by send_email's own checks before Smartlead sees it",
      "the inbox's limit is the lower of ours",
    ],
  },
  {
    criterion:
      "9. A dry-run smoke test of 50 touches (comply → send → replies) passes every guardrail",
    tests: ["50 touches pass every guardrail end to end"],
  },
  {
    criterion:
      "10. The production backfill runs only after a recorded approval, once; a defaulted card never runs it",
    tests: [
      "opens ONE card; nothing runs before an approval",
      "Archie's 'run' approves it; it runs once",
      "a card left to its deadline defaults to 'don't run'",
    ],
  },
  {
    criterion:
      "Safety layer: the send path, provider and node guard files are CODEOWNERS-protected",
    tests: ["every safety path has an owner"],
  },
];

export async function runV4Phase3Gate(root: string): Promise<{ criteria: GateCriterion[] }> {
  const criteria: GateCriterion[] = [];

  // 2 and 3: every node's eval set, with its cost per run.
  for (const r of await runAllNodeEvals(root, () => openSqliteStorage(":memory:")))
    criteria.push({
      criterion: `2–3. ${r.node}: eval passes in the sandbox, cost within 1.5× of £${r.expected_cost_gbp}`,
      status: r.passed ? "passed" : "failed",
      evidence: `${r.cases} cases; ${Object.entries(r.metrics)
        .map(([k, v]) => `${k} ${Number(v.toFixed(3))}`)
        .join(
          ", ",
        )} (thresholds ${JSON.stringify(r.thresholds)}); cost/run £${r.cost_per_run_gbp.toFixed(5)} on fakes${r.failures.length ? `; ${r.failures.join(" | ")}` : ""}`,
    });

  const out = join(mkdtempSync(join(tmpdir(), "ae-gate-v4p3-")), "results.json");
  try {
    execFileSync(
      "pnpm",
      ["exec", "vitest", "run", ...FILES, "--reporter=json", `--outputFile=${out}`],
      {
        cwd: root,
        stdio: "pipe",
      },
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
      const hits = results.filter((r) => r.fullName.includes(t));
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
