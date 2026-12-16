import { writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { parseArgs } from "node:util";
import { gateMarkdown } from "@ae/agent-runner";
import { openSqliteStorage } from "@ae/storage/sqlite";
import { runDeptStep1Gate } from "../apps/api/src/gates/dept-step1.ts";
import { runDeptStep2Gate } from "../apps/api/src/gates/dept-step2.ts";
import { runDeptStep3Gate } from "../apps/api/src/gates/dept-step3.ts";
import { ROOT } from "./lib.ts";

// Departments plan gates: `pnpm gate:dept --step N` writes docs/gates/dept-stepN.md
// (brain/build-reports/departments-plan.md). Each step stops for Archie's approval.
const { values } = parseArgs({ options: { step: { type: "string", default: "1" } } });
const GATES: Record<
  string,
  (
    s: Awaited<ReturnType<typeof openSqliteStorage>>,
    root: string,
  ) => ReturnType<typeof runDeptStep1Gate>
> = {
  "1": runDeptStep1Gate,
  "2": runDeptStep2Gate,
  "3": runDeptStep3Gate,
};
const run = GATES[values.step as string];
if (!run) throw new Error(`no departments gate for step ${values.step}`);
const storage = await openSqliteStorage(":memory:");
const r = await run(storage, ROOT);
const md = gateMarkdown(`dept-step${values.step}`, r.criteria, [
  "Synthetic data on a scratch database, fakes only, dry-run. Nothing external happened.",
  "Each line is one test.",
]);
writeFileSync(resolve(ROOT, `docs/gates/dept-step${values.step}.md`), md);
console.log(md);
await storage.close();
