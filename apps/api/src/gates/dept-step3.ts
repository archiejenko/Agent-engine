import { vitestGate } from "./vitest-gate.ts";

/**
 * Departments plan, step 3 gate (brain/build-reports/departments-plan.md): the outbound spec prose
 * (a draft until Archie signs it) and the department's memory, in R2 with versions. One gate line per
 * test:
 * - dept-memory.test.ts:
 *   - versions: every write is a new version and nothing is overwritten; two writers at once both land;
 *     the R2 adapter writes create-only and lists in pages; local files behave the same;
 *   - rules: untrusted runs can't write; no emails or phone numbers; instructions.md is Archie's;
 *     the facts cap; rollback is a new version; sources.md is generated from the registry;
 *   - lessons: Archie's words verbatim, the "why" and "principle" written later as an agent version;
 *   - the 6,000-token budget: facts always, lessons only on a matching topic, skipped files named;
 *   - THE PROOF: Telegram reject-with-reason → lesson file written → the next run on the same topic
 *     loads it (and a run on another topic doesn't); a lesson missed at the time is caught up.
 * - departments.test.ts: the spec parses, all nine sections are present, a signed spec needs Archie and
 *   a date, the memory numbers are checked, each decision type teaches one department.
 * - dept-inbox.test.ts: every run logs a memory_load step; the inbox is unchanged otherwise.
 * - core-phase3.test.ts: Telegram approvals still follow T1-T3.
 * - architecture.test.ts: storage stays behind the Storage interface; only keys.ts reads keys.
 * Everything runs on fakes, scratch SQLite and in-memory or temporary blob stores.
 * `pnpm gate:dept --step 3` → docs/gates/dept-step3.md.
 */
const FILES = [
  { file: "packages/infra/src/__tests__/dept-memory.test.ts", what: "memory + lessons" },
  { file: "packages/config/src/departments.test.ts", what: "department spec" },
  { file: "packages/infra/src/__tests__/dept-inbox.test.ts", what: "inbox (memory_load step)" },
  { file: "packages/infra/src/__tests__/core-phase3.test.ts", what: "Telegram approvals" },
  { file: "tests/architecture.test.ts", what: "architecture" },
];

export async function runDeptStep3Gate(_storage: unknown, root: string) {
  return vitestGate(FILES, root);
}
