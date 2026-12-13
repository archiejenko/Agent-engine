import { vitestGate } from "./vitest-gate.ts";

/**
 * Core build Phase 4 gate: outbound wiring and analytics (core-build-plan.md §4.4). The evidence IS the
 * tests: the Phase 4 end-to-end test (URL → research ticket → ICP idea tickets → approval → list of 25 →
 * plan → campaign ticket → analytics traced to rows), plus the existing fakes for enrichment,
 * verification, the Smartlead push and events back. Each test becomes one gate line, so the gate can't
 * say more than the tests prove. Everything runs on fakes and scratch SQLite; nothing external happens.
 * `pnpm gate:core --phase 4` → docs/gates/core-phase4.md.
 */
const FILES = [
  { file: "apps/api/src/core-phase4.test.ts", what: "Phase 4" },
  { file: "packages/nodes/src/__tests__/outbound-e2e.test.ts", what: "outbound e2e (fakes)" },
  { file: "packages/nodes/src/__tests__/smartlead.test.ts", what: "Smartlead (fake)" },
];

export async function runCorePhase4Gate(_storage: unknown, root: string) {
  return vitestGate(FILES, root);
}
