/**
 * Runs every v4 node eval set and prints one line per node.
 *
 *   pnpm eval:nodes                 the sandbox setup (fake model, fake email, no keys): what CI runs
 *   pnpm eval:nodes --real          prints what a real-model run would cost, then stops
 *   pnpm eval:nodes --real --yes    runs the model-measured sets (brief, verify, write_message,
 *                                   handle_reply) on the real Claude model, then records the result in
 *                                   evals/real-model.json and docs/gates/v4-real-evals.md (addition 4:
 *                                   no live send until every set has passed this way at its current hash)
 *
 * The real run needs ANTHROPIC_API_KEY (environment or .dev.vars); the key is never printed or recorded.
 */
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { loadModelsConfig } from "@ae/config";
import { NODE_CATALOGUE } from "@ae/graph";
import { runAllNodeEvals } from "@ae/nodes/evals";
import { AnthropicModelClient } from "@ae/ports/anthropic";
import { openSqliteStorage } from "@ae/storage/sqlite";
import { currentManifest, type RealRun, readRealRuns, writeEvalRecord } from "./eval-record.ts";
import { loadDevVars, ROOT } from "./lib.ts";

const real = process.argv.includes("--real");
const yes = process.argv.includes("--yes");

/** Model-measured sets and roughly how many model calls each makes (a retry or two included). */
const MEASURED: Record<string, number> = {
  brief: 30,
  verify: 100,
  write_message: 75,
  handle_reply: 90,
};

const line = (r: Awaited<ReturnType<typeof runAllNodeEvals>>[number]) =>
  `${r.passed ? "PASS" : "FAIL"} ${r.node.padEnd(20)} ${String(r.cases).padStart(4)} cases  ${JSON.stringify(r.metrics)}  cost/run £${r.cost_per_run_gbp.toFixed(5)} (expected £${r.expected_cost_gbp})${r.failures.length ? `  ${r.failures.join(" | ")}` : ""}`;

if (!real) {
  const results = await runAllNodeEvals(ROOT, () => openSqliteStorage(":memory:"));
  for (const r of results) console.log(line(r));
  if (results.some((r) => !r.passed)) process.exit(1);
  process.exit(0);
}

// --real: cost first (CLAUDE.md: costed beforehand), from each node's contract estimate.
const estimate = Object.entries(MEASURED).reduce((sum, [set, calls]) => {
  const n = NODE_CATALOGUE.find((x) => x.eval_set === set);
  return sum + calls * (n?.expected_cost_gbp ?? 0.01) * 2; // ×2: real time, not the batch discount
}, 0);
const models = [...new Set(Object.values(loadModelsConfig().roles).map((r) => r.model))].join(", ");
console.log(
  `A real-model run makes about ${Object.values(MEASURED).reduce((a, b) => a + b, 0)} calls to ${models}, estimated £${estimate.toFixed(2)} (from the node contracts; real-time prices).`,
);
if (!yes) {
  console.log("Nothing was run. Add --yes to run it.");
  process.exit(0);
}
const apiKey = process.env.ANTHROPIC_API_KEY ?? loadDevVars().ANTHROPIC_API_KEY;
if (!apiKey) {
  console.error("ANTHROPIC_API_KEY isn't set (environment or .dev.vars). Nothing was run.");
  process.exit(1);
}
const model = new AnthropicModelClient(loadModelsConfig().roles, { apiKey });
const results = await runAllNodeEvals(ROOT, () => openSqliteStorage(":memory:"), { model });
const manifest = currentManifest(ROOT);
const at = new Date().toISOString();
const bySet = new Map(readRealRuns(ROOT).map((r) => [r.eval_set, r]));
for (const r of results) {
  const set = NODE_CATALOGUE.find((n) => `${n.node_id}@${n.version}` === r.node)?.eval_set;
  if (!set) continue;
  bySet.set(set, {
    eval_set: set,
    sha256: manifest[set] as string,
    model: MEASURED[set] !== undefined ? models : "none (code only: no model in this set)",
    at,
    passed: r.passed,
    metrics: r.metrics,
    cost_per_run_gbp: r.cost_per_run_gbp,
  } satisfies RealRun);
}
const runs = [...bySet.values()].sort((a, b) => a.eval_set.localeCompare(b.eval_set));
writeEvalRecord(ROOT, runs);
for (const r of results) console.log(line(r));

const rows = runs
  .map(
    (r) =>
      `| ${r.eval_set} | ${r.passed ? "passed" : "**failed**"} | ${r.model} | ${Object.entries(
        r.metrics,
      )
        .map(([k, v]) => `${k} ${Number(v.toFixed(3))}`)
        .join(", ")} | £${r.cost_per_run_gbp.toFixed(5)} | \`${r.sha256.slice(0, 12)}\` |`,
  )
  .join("\n");
writeFileSync(
  join(ROOT, "docs/gates/v4-real-evals.md"),
  `---
title: v4 real-model eval run (addition 4)
date: ${at.slice(0, 10)}
---

# Real-model eval run

Run on ${at} with \`pnpm eval:nodes --real --yes\`. **No node sends live until every set below has passed
at its current hash** (\`evals/manifest.json\`); a changed set needs a new run. Sets marked "code only"
have no model in them and test our code.

| Eval set | Result | Model | Metrics | Cost per run | Set hash |
|---|---|---|---|---|---|
${rows}

${runs.every((r) => r.passed) ? "Every set passed: live sends are no longer blocked by this precondition." : "**At least one set failed: live sends stay refused.**"}
`,
);
if (results.some((r) => !r.passed)) process.exit(1);
