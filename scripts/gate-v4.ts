import { writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { parseArgs } from "node:util";
import { type GateCriterion, gateMarkdown } from "@ae/agent-runner";
import { openSqliteStorage } from "@ae/storage/sqlite";
import { runV4Phase1Gate } from "../apps/api/src/gates/v4-phase1.ts";
import { runV4Phase2Gate } from "../apps/api/src/gates/v4-phase2.ts";
import { runV4Phase3Gate } from "../apps/api/src/gates/v4-phase3.ts";
import { runV4Phase4Gate } from "../apps/api/src/gates/v4-phase4.ts";
import { runV4Phase4bGate } from "../apps/api/src/gates/v4-phase4b.ts";
import { runV4Phase4cGate } from "../apps/api/src/gates/v4-phase4c.ts";
import { runV4Phase5Gate } from "../apps/api/src/gates/v4-phase5.ts";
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
  "4": () => runV4Phase4Gate(ROOT),
  "4b": () => runV4Phase4bGate(ROOT),
  "4c": () => runV4Phase4cGate(ROOT),
  "5": () => runV4Phase5Gate(ROOT),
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
  "4": [
    "Sandbox setup throughout: fake model behind the real Batch API queue, fake email, a fake Smartlead, no keys, synthetic rows. Nothing external happened; the kill switch stayed on (rule 9).",
    "The compiled graph runs on the one interpreter (`runGraph`) with the opportunity bindings in @ae/nodes. Hosting compiled opportunity runs in the Workers runtime (approvals that wait days, batch waits resumed by the scheduled batch job) is NOT part of this gate: see the build report, 'Before the live step'.",
    "Finding: the configured email footer's opt-out line (\"reply 'no thanks'\") doesn't match the UK pack's opt-out patterns, so comply@1 blocks it. The smoke test uses wording the pack accepts. Archie decides which to change (his copy or the pack) before any live send.",
    "Rules are parsed by a small grammar (packages/opportunity/src/expr.ts) and never evaluated as code; a static test checks no eval or Function in the package.",
    "`pnpm check` (typecheck + lint + every test, including every earlier gate's test) was green before the commit that carries this report.",
  ],
};
NOTES["4b"] = [
  "Sandbox setup throughout: fake model behind the real Batch API queue, fake email, fake keys, synthetic rows, a test clock that moves past every sleep. Nothing external happened; the kill switch stayed on (rule 9).",
  "The hosted runs use the SAME `graph_run` workflow definition Cloudflare runs as GraphRunWorkflow, on the local persisted-step engine (the same step.do / step.sleep / step.waitForEvent contract). The Worker bundle check builds the real bundle with Wrangler and boots it in workerd.",
  'Footer wording: double quotes around "stop" instead of Archie\'s single quotes, because the unchanged UK pack\'s pattern is `reply "stop"`; a punctuation-only change.',
  "Sales linking itself isn't built (the phase after this one): until it is, nothing can enter `distribute`, by design.",
  "`pnpm check` (typecheck + lint + every test, including every earlier gate's test) was green before the commit that carries this report.",
];
NOTES["4c"] = [
  "Sandbox setup throughout: fake model behind the real Batch API queue, fake email, fake Stripe (signed webhooks, test-mode ids), a test clock. Nothing external happened; the kill switch stayed on (rule 9).",
  "The end-to-end tests run the hosted graph (Phase 4b) to a sent touch, then the real API routes: Archie's checkout link, the public offer page, the Stripe webhook and the claim flow.",
  "The wire test on Archie's deployment is the same flow with Stripe in test mode and the test card (docs/runbooks/sales-link.md). Until it has run, opportunity #1 can't enter distribute.",
  "`pnpm check` (typecheck + lint + every test, including every earlier gate's test) was green before the commit that carries this report.",
];
NOTES["5"] = [
  "Sandbox setup throughout: fake model behind the real Batch API queue, fake email, synthetic and fixture rows, seeded randomness. Nothing external happened; the kill switch stayed on (rule 9).",
  "Hand-computed references: the bandit's shares were checked against Evan Miller's closed form for P(B beats A) with Beta posteriors, computed independently; the portfolio fixtures are worked in pence in the test comments.",
  "Archie's follow-up (2026-12-04): at S2 a send skips the Email draft card and a seeded 20% get a Sample review card after sending; S2 stays locked until 50 real sends, edit rate ≤ 10% on his approvals and zero comply, verify or complaint breaches, counted on real sends only (never synthetic, dry-run, sandbox, probe or holdout). While dry-run stays on (rule 9) no send is real, so the lock can't open before the live step.",
  "The weekly split is advice only (allocation:current) until at least two real opportunities have real revenue; with one opportunity it is moot. Per-opportunity spend is held by the existing caps and stage caps, not by the split.",
  "`pnpm check` (typecheck + lint + every test, including every earlier gate's test) was green before the commit that carries this report.",
];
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
