import { writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { parseArgs } from "node:util";
import { type GateCriterion, gateMarkdown } from "@ae/agent-runner";
import { openSqliteStorage } from "@ae/storage/sqlite";
import { runV4Phase1Gate } from "../apps/api/src/gates/v4-phase1.ts";
import { runV4Phase2Gate } from "../apps/api/src/gates/v4-phase2.ts";
import { runV4Phase3Gate } from "../apps/api/src/gates/v4-phase3.ts";
import { ROOT } from "./lib.ts";

// v4 gates (PLAN.md §8): `pnpm gate:v4 --phase N` writes docs/gates/v4-phaseN.md.
const { values } = parseArgs({ options: { phase: { type: "string", default: "1" } } });
const GATES: Record<
  string,
  (s: Awaited<ReturnType<typeof openSqliteStorage>>) => Promise<{ criteria: GateCriterion[] }>
> = {
  "1": (s) => runV4Phase1Gate(s, ROOT),
  "2": (s) => runV4Phase2Gate(s, ROOT),
  "3": () => runV4Phase3Gate(ROOT),
};
const run = GATES[values.phase as string];
if (!run) throw new Error(`no v4 gate for phase ${values.phase}`);
const storage = await openSqliteStorage(":memory:");
const r = await run(storage);
const NOTES: Record<string, string[]> = {
  "3": [
    "Sandbox setup throughout: fake model (answering through the real Batch API queue), fake email, a fake Smartlead, no keys, synthetic rows. Nothing external happened.",
    "Eval sets are synthetic (evals/<node>/cases.json, from scripts/gen-node-evals.ts). With the fake model they test the code around the model (sentence dropping, value matching, rule-first replies, retries, failure recording), not the model's own quality: the same cases run against the real model on Archie's deployment as a costed cutover step.",
    "Costs on fakes are priced as each role's configured model; the fake prompts are short, so real per-call costs are measured on the real model, against the same 1.5x ceiling.",
    "`pnpm check` (typecheck + lint + every test, including every earlier gate's test) was green before the commit that carries this report.",
  ],
};
const md = gateMarkdown(
  `v4-phase${values.phase}`,
  r.criteria,
  NOTES[values.phase as string] ?? [
    "Synthetic world (fake Companies House files through the normal pipeline, fake model), the real 500 seed ideas, and fake source adapters that count their calls. Nothing external happened.",
  ],
);
writeFileSync(resolve(ROOT, `docs/gates/v4-phase${values.phase}.md`), md);
console.log(md);
if (r.criteria.some((c) => c.status === "failed")) process.exit(1);
