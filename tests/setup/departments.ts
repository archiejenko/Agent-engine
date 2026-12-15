import type { Department } from "@ae/config/departments";
import { vi } from "vitest";

/**
 * Departments step 2 (2026-12-15): the action policy defers every send and every paid call while the
 * outbound department sits at level 0 with a £0 approval threshold (decisions E and J). Tests written
 * before step 2 test OTHER guardrails (caps, allocation gate, ladder, sends in dry run), so by default
 * they see the bundled departments raised as far as config allows: level 3, with the approval threshold
 * and the department's daily cap both at the global daily cap (which stays the ceiling).
 *
 * This only replaces the DEFAULT the registry, budget and ladder fall back to. The step 2 tests
 * (packages/infra/src/__tests__/dept-policy.test.ts) pass the real spec in explicitly and pin its
 * level 0 / £0 values; the step 1 tests read the real spec through loadDepartments.
 * Production has no such switch: this file is only a Vitest setup file.
 */
vi.mock("../../packages/infra/src/departments/registry.ts", async (importOriginal) => {
  const real =
    await importOriginal<typeof import("../../packages/infra/src/departments/registry.ts")>();
  const { loadInfraConfig } = await import("@ae/config");
  const cap = loadInfraConfig().caps.global_per_day_gbp;
  let raised: Promise<Map<string, Department>> | null = null;
  return {
    ...real,
    bundledDepartments: () => {
      raised ??= real.bundledDepartments().then(
        (m) =>
          new Map(
            [...m].map(([k, d]) => [
              k,
              {
                ...d,
                spec: {
                  ...d.spec,
                  autonomy_level: 3,
                  spend: { ...d.spec.spend, daily_spend_gbp: cap, approval_threshold_gbp: cap },
                },
              },
            ]),
          ),
      );
      return raised;
    },
  };
});

/**
 * The same reason, for the policy itself: under the real policy every external call outside an approved
 * campaign defers at every level (by design), so tests of the claim flow, sends in dry run, integrations
 * and the older gates would stop at the first call. By default they see the policy as it stood before
 * step 2 (only wallet_spend is blocked). dept-policy.test.ts calls `vi.unmock("@ae/guardrails")` and
 * tests the real one.
 */
vi.mock("@ae/guardrails", async (importOriginal) => {
  const real = await importOriginal<typeof import("@ae/guardrails")>();
  return {
    ...real,
    actionPolicy: (i: Parameters<typeof real.actionPolicy>[0]) => {
      const action = i.action ?? "publish_external";
      return action === "wallet_spend"
        ? { verdict: "block" as const, rule: "wallet_spend is always blocked", action }
        : {
            verdict: "proceed" as const,
            rule: "test default (see tests/setup/departments.ts)",
            action,
          };
    },
  };
});
