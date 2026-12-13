import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { GateCriterion } from "@ae/agent-runner";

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

interface VitestJson {
  testResults: {
    name: string;
    assertionResults: { fullName: string; status: string; failureMessages: string[] }[];
  }[];
}

export async function runCorePhase4Gate(_storage: unknown, root: string) {
  const dir = mkdtempSync(join(tmpdir(), "gate-core4-"));
  const out = join(dir, "vitest.json");
  try {
    execFileSync(
      "npx",
      ["vitest", "run", ...FILES.map((f) => f.file), "--reporter=json", `--outputFile=${out}`],
      { cwd: root, stdio: "ignore" },
    );
  } catch {
    // A failing test exits non-zero; its result is still in the file and becomes a failed line.
  }
  let json: VitestJson;
  try {
    json = JSON.parse(readFileSync(out, "utf8")) as VitestJson;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
  const criteria: GateCriterion[] = [];
  for (const f of FILES) {
    const res = json.testResults.find((t) => t.name.endsWith(f.file));
    if (!res) {
      criteria.push({
        criterion: `${f.what}: tests ran`,
        status: "failed",
        evidence: "no results",
      });
      continue;
    }
    for (const a of res.assertionResults)
      criteria.push({
        criterion: `${f.what}: ${a.fullName}`,
        status: a.status === "passed" ? "passed (synthetic)" : "failed",
        evidence:
          a.status === "passed"
            ? `${f.file} passed`
            : ((a.failureMessages[0] ?? a.status).split("\n")[0]?.slice(0, 300) ?? a.status),
      });
  }
  return { criteria };
}
