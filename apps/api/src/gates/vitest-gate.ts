import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { GateCriterion } from "@ae/agent-runner";

/**
 * Shared by the core build gates whose evidence IS the tests: runs the given test files once with
 * Vitest's JSON reporter and turns each test into one gate line, so a gate can't claim more than its
 * tests prove. A failing test becomes a failed line with the first line of its error.
 */
interface VitestJson {
  testResults: {
    name: string;
    assertionResults: { fullName: string; status: string; failureMessages: string[] }[];
  }[];
}

export async function vitestGate(files: { file: string; what: string }[], root: string) {
  const dir = mkdtempSync(join(tmpdir(), "gate-core-"));
  const out = join(dir, "vitest.json");
  try {
    execFileSync(
      "npx",
      ["vitest", "run", ...files.map((f) => f.file), "--reporter=json", `--outputFile=${out}`],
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
  for (const f of files) {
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
