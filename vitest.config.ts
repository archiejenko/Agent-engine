import { defineConfig } from "vitest/config";

/**
 * Test files that start a real browser (Playwright, Chromium). Every file that imports playwright must be
 * listed here (tests/architecture.test.ts checks it).
 */
export const BROWSER_TESTS = [
  "tests/mobile-layout.test.ts",
  "tests/os-shell.test.ts",
  "tests/outbound-account-ui.test.ts",
  "tests/outbound-cockpit-ui.test.ts",
  "tests/outbound-plan-ui.test.ts",
  "tests/outbound-preflight-ui.test.ts",
  "tests/outbound-queue-ui.test.ts",
  "tests/outbound-research-ui.test.ts",
  "tests/sources-ui.test.ts",
];

/**
 * Browser tests run one file at a time, after every other test (Archie, 2026-12-07). On a 4-CPU machine,
 * Chromium instances started alongside ~170 unit-test files made page waits time out under load. Even 2
 * browser files at once reproducibly timed out one os-shell test (it walks ~30 routes), and 1 never did.
 * Cost: about 40 s more. There are no retries, so a real failure still fails.
 */
export const BROWSER_MAX_WORKERS = 1;

/**
 * Departments step 2: tests written before the action policy see the departments raised (level 3); the
 * step 2 tests pass the real spec explicitly. See tests/setup/departments.ts.
 */
const shared = {
  environment: "node" as const,
  testTimeout: 30_000,
  setupFiles: ["tests/setup/departments.ts"],
};

export default defineConfig({
  test: {
    projects: [
      {
        test: {
          ...shared,
          name: "unit",
          include: ["packages/*/src/**/*.test.ts", "apps/*/src/**/*.test.ts", "tests/**/*.test.ts"],
          exclude: ["**/node_modules/**", ...BROWSER_TESTS],
          sequence: { groupOrder: 0 },
        },
      },
      {
        test: {
          ...shared,
          name: "browser",
          include: BROWSER_TESTS,
          maxWorkers: BROWSER_MAX_WORKERS,
          sequence: { groupOrder: 1 },
        },
      },
    ],
  },
});
