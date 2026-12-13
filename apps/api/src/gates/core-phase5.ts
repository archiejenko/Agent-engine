import { vitestGate } from "./vitest-gate.ts";

/**
 * Core build Phase 5 gate: the watcher and fixer, plus Archie's two Phase 4 decisions that changed
 * code (2026-12-13). The evidence IS the tests, one gate line each:
 * - watcher.test.ts: model-free 15-minute checks, incidents, the closed fixer list (max 2 attempts, then
 *   escalate), the action deny-list, one capped model call per new incident and none on a quiet tick.
 * - smartlead.test.ts: campaigns are created PAUSED, only the dashboard launch card starts one, its
 *   checks run first, and the engine's status and Smartlead's always match (a mismatch is an incident).
 * - offer-figures tests: one idea card proposing updated offer figures after 30 days of real data.
 * Everything runs on fakes and scratch SQLite; nothing external happens.
 * `pnpm gate:core --phase 5` → docs/gates/core-phase5.md.
 */
const FILES = [
  { file: "packages/infra/src/__tests__/watcher.test.ts", what: "watcher + fixer" },
  { file: "apps/api/src/watcher-urgent.test.ts", what: "wide fix → urgent Telegram" },
  { file: "packages/nodes/src/__tests__/smartlead.test.ts", what: "Smartlead (fake)" },
  { file: "packages/nodes/src/__tests__/offer-figures.test.ts", what: "offer figures" },
  { file: "packages/storage/src/__tests__/offer-figures.test.ts", what: "offer figures evidence" },
];

export async function runCorePhase5Gate(_storage: unknown, root: string) {
  return vitestGate(FILES, root);
}
