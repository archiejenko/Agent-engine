import { writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { parseArgs } from "node:util";
import { gateMarkdown } from "@ae/agent-runner";
import { openSqliteStorage } from "@ae/storage/sqlite";
import { runCorePhase1Gate } from "../apps/api/src/gates/core-phase1.ts";
import { runCorePhase2Gate } from "../apps/api/src/gates/core-phase2.ts";
import { runCorePhase3Gate } from "../apps/api/src/gates/core-phase3.ts";
import { runCorePhase4Gate } from "../apps/api/src/gates/core-phase4.ts";
import { runCorePhase5Gate } from "../apps/api/src/gates/core-phase5.ts";
import { ROOT } from "./lib.ts";

// Core build gates: `pnpm gate:core --phase N` writes docs/gates/core-phaseN.md (core-build-plan.md).
const { values } = parseArgs({ options: { phase: { type: "string", default: "1" } } });
const GATES: Record<
  string,
  (
    s: Awaited<ReturnType<typeof openSqliteStorage>>,
    root: string,
  ) => ReturnType<typeof runCorePhase1Gate>
> = {
  "1": (s) => runCorePhase1Gate(s),
  "2": runCorePhase2Gate,
  "3": runCorePhase3Gate,
  "4": runCorePhase4Gate,
  "5": runCorePhase5Gate,
};
const run = GATES[values.phase as string];
if (!run) throw new Error(`no core build gate ${values.phase}`);
const storage = await openSqliteStorage(":memory:");
const r = await run(storage, ROOT);
const md = gateMarkdown(`core-phase${values.phase}`, r.criteria, [
  "Synthetic data on a scratch database, fakes only, dry-run. Nothing external happened.",
  ...(values.phase === "3"
    ? [
        "Telegram: the fake client only. The real bot is created and connected by Archie (docs/runbooks/telegram.md).",
      ]
    : []),
  ...(values.phase === "4"
    ? [
        "Each line is one test. Live (real Gemini, treg, NeverBounce, Smartlead) is outbound Gate A, on Archie's deployment.",
      ]
    : []),
  ...(values.phase === "5"
    ? [
        "Each line is one test. Watcher thresholds are assumed (packages/config/src/watcher.json) and alert-free for the first 7 days (record only).",
      ]
    : []),
]);
writeFileSync(resolve(ROOT, `docs/gates/core-phase${values.phase}.md`), md);
console.log(md);
await storage.close();
