/**
 * Runs every v4 node eval set in the sandbox setup (fake model, fake email, no keys, synthetic rows) and
 * prints one line per node. Usage: pnpm eval:nodes
 */

import { runAllNodeEvals } from "@ae/nodes/evals";
import { openSqliteStorage } from "@ae/storage/sqlite";
import { ROOT } from "./lib.ts";

const results = await runAllNodeEvals(ROOT, () => openSqliteStorage(":memory:"));
for (const r of results)
  console.log(
    `${r.passed ? "PASS" : "FAIL"} ${r.node.padEnd(20)} ${String(r.cases).padStart(4)} cases  ${JSON.stringify(r.metrics)}  cost/run £${r.cost_per_run_gbp.toFixed(5)} (expected £${r.expected_cost_gbp})${r.failures.length ? `  ${r.failures.join(" | ")}` : ""}`,
  );
if (results.some((r) => !r.passed)) process.exit(1);
