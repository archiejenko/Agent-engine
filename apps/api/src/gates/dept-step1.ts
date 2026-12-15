import { vitestGate } from "./vitest-gate.ts";

/**
 * Departments plan, step 1 gate (brain/build-reports/departments-plan.md): the department spec, the
 * per-department inbox and timers. The evidence IS the tests, one gate line each:
 * - departments.test.ts + departments-bundle.test.ts: the spec is validated and bundled for the Worker.
 * - dept-inbox.test.ts: duplicate source ids give one event; quick events share one run; one run at a
 *   time per department; failed runs retry then dead-letter; a dead worker's run is caught by its lease.
 * - dept-inbox-webhook.test.ts: a signed Smartlead reply becomes one inbox event and wakes the inbox.
 * - dept-timers.test.ts: a due timer gives exactly one event across two ticks; schedules across BST;
 *   set_followup's limits and its path through the tool registry.
 * - architecture.test.ts: CODEOWNERS covers departments/ and the loader (rule 14).
 * Everything runs on fakes and scratch SQLite; nothing external happens.
 * `pnpm gate:dept --step 1` → docs/gates/dept-step1.md.
 */
const FILES = [
  { file: "packages/config/src/departments.test.ts", what: "department spec" },
  { file: "tests/departments-bundle.test.ts", what: "spec bundle" },
  { file: "packages/infra/src/__tests__/dept-inbox.test.ts", what: "inbox" },
  { file: "apps/api/src/dept-inbox-webhook.test.ts", what: "Smartlead → inbox" },
  { file: "packages/infra/src/__tests__/dept-timers.test.ts", what: "timers" },
  { file: "tests/architecture.test.ts", what: "architecture (incl. rule 14 CODEOWNERS)" },
];

export async function runDeptStep1Gate(_storage: unknown, root: string) {
  return vitestGate(FILES, root);
}
