import { vitestGate } from "./vitest-gate.ts";

/**
 * Departments plan, step 2 gate (brain/build-reports/departments-plan.md): proceed / block / defer on
 * every tool call, and the department spend cap. The evidence IS the tests, one gate line each:
 * - dept-policy.test.ts: the policy table for every action at every level; an untyped tool defers; a
 *   deferred call runs nothing, records no effect and reserves nothing; wallet_spend is always blocked; a
 *   task in no department is judged at level 0; the department cap is a scope on every reservation and
 *   refuses before the call; the level caps the node ladder (0→D1 … 3→V3); at level 0 an approved send
 *   goes out exactly once; £0 spends proceed at a £0 threshold; a dry run records the verdict and
 *   continues, still under the spend caps; nothing can write a spec or the levels file; CODEOWNERS
 *   covers them.
 * - go-live-prerequisite.test.ts: Go live is refused until a dry run has recorded a policy verdict; the
 *   policy probe makes that dry run (global switch ON only) and writes its verdict to the run log.
 * - architecture.test.ts: only keys.ts reads keys; CODEOWNERS covers the safety layer (rule 14).
 * - spend-gateway.test.ts and global-cap.test.ts: the existing caps still hold with the new scope.
 * Everything runs on fakes and scratch SQLite; nothing external happens.
 * `pnpm gate:dept --step 2` → docs/gates/dept-step2.md.
 */
const FILES = [
  {
    file: "packages/infra/src/__tests__/dept-policy.test.ts",
    what: "action policy + department cap",
  },
  {
    file: "apps/api/src/go-live-prerequisite.test.ts",
    what: "go-live prerequisite (policy verdicts before Go live)",
  },
  { file: "tests/architecture.test.ts", what: "architecture (keys.ts only; rule 14 CODEOWNERS)" },
  { file: "packages/infra/src/__tests__/spend-gateway.test.ts", what: "spend gateway" },
  { file: "packages/infra/src/__tests__/global-cap.test.ts", what: "global cap" },
];

export async function runDeptStep2Gate(_storage: unknown, root: string) {
  return vitestGate(FILES, root);
}
