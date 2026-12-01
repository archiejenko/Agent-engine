import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { type GateCriterion, gateMarkdown } from "@ae/agent-runner";
import { ROOT } from "./lib.ts";

/**
 * Integrations gates (brain/build-reports/integrations-plan.md §4): `pnpm gate:integrations --phase N`
 * writes docs/gates/integrations-IN.md. Each gate check is proven by named tests; this runs those test
 * files and reports every check with the tests behind it. A check passes only when ALL its tests ran and
 * passed (a renamed or skipped test fails the check, it doesn't vanish).
 */
const { values } = parseArgs({ options: { phase: { type: "string", default: "1" } } });

interface Check {
  criterion: string;
  /** Substrings of full test names; each must match at least one test, and every match must pass. */
  tests: string[];
}

const GATES: Record<string, { files: string[]; checks: Check[]; notes: string[] }> = {
  "1": {
    files: [
      "packages/infra/src/__tests__/integrations.test.ts",
      "packages/ports/src/mcp-real.test.ts",
      "tests/mcp-worker.test.ts",
      "tests/worker-bundle.test.ts",
      "tests/architecture.test.ts",
    ],
    checks: [
      {
        criterion:
          "1. An unlisted tool is refused (not registered, and not offered by the server URL)",
        tests: ["an unlisted remote tool can't be called", "the URL offers only OUR tools"],
      },
      {
        criterion:
          "2. A schema change is refused, pauses the source (schema_drift) and opens one decision",
        tests: [
          "a changed schema is refused, pauses the source as schema_drift and opens ONE decision",
        ],
      },
      {
        criterion: "3. A tool with no pin runs dry only",
        tests: ["a tool with no pin runs dry only"],
      },
      {
        criterion: "4. Every result is untrusted, also when rule 17 replays an earlier result",
        tests: [
          "live: the result is untrusted",
          "an external call's untrusted result comes back untrusted on replay",
        ],
      },
      {
        criterion:
          "5. A key never appears in a result, call log, cost event or the transport's record",
        tests: ["a key never appears in any result", "the key goes in a header, never the URL"],
      },
      {
        criterion: "6. Cost events are written (a cache hit costs £0) and effects are recorded",
        tests: [
          "live: the result is untrusted, a cost event is written",
          "comes back untrusted on replay",
        ],
      },
      {
        criterion:
          "7. Dry run and sandbox make zero network calls, including tools that spend money",
        tests: [
          "dry run (kill switch on, the default) never touches the network",
          "the sandbox never touches the network",
        ],
      },
      {
        criterion:
          "8. A variable-cost tool reserves its maximum before the call, settles the real cost, and keeps the max on an unknown failure",
        tests: [
          "reserves the max BEFORE the call",
          "on an unknown failure the max stays counted",
          "a cost above the reserved max raises an overrun alert",
          "can't run live without the hard budget",
          "in dry run nothing is reserved",
          "a variable-cost tool must spend",
        ],
      },
      {
        criterion:
          "9. A bad config is refused (never-allowed tool, unknown key, missing source, lane wider than its source, duplicate name); Exa's agent_run is never allowed",
        tests: [
          "refuses a never-allowed tool, an unknown key, a missing source and a lane wider than its source",
          "never allows Exa's agent_run",
          "every integration key is in the catalogue",
        ],
      },
      {
        criterion:
          "10. Lanes and roles: paid data never reaches an open-lane task; only researchers call research tools",
        tests: [
          "an open-lane task can't call a paid_own_use tool",
          "only the researcher role may call a research tool",
        ],
      },
      {
        criterion:
          "11. The real MCP adapter (official client) works over the wire and inside workerd; the production Worker still builds and runs",
        tests: [
          "calls one tool and returns its JSON",
          "refuses a response over the size cap",
          "reads a tool schema and calls the tool from inside a Worker",
          "worker",
        ],
      },
      {
        criterion:
          "12. Safety layer: new files are CODEOWNERS-protected; no code but the adapter reads a server's tool list; tools are registered in one place",
        tests: [
          "every safety path has an owner",
          "only the MCP adapter reads a server's tool list",
          "integration tools are registered in one place",
        ],
      },
    ],
    notes: [
      "Fakes only: a recorded-fixture MCP client, a fake key store and an in-process fake MCP server for the real adapter. No key exists in the build session and nothing called a real server.",
      "Exa's tools ship unpinned, so they run dry only until Archie runs `pnpm integrations:pin exa` with EXA_API_KEY and merges the reviewed pins (I2).",
      "`pnpm check` (typecheck + lint + every test) was green before the commit that carries this report.",
    ],
  },
};

const gate = GATES[values.phase as string];
if (!gate) throw new Error(`no integrations gate for phase ${values.phase}`);

const out = join(mkdtempSync(join(tmpdir(), "ae-gate-int-")), "results.json");
try {
  execFileSync(
    "pnpm",
    ["exec", "vitest", "run", ...gate.files, "--reporter=json", `--outputFile=${out}`],
    { cwd: ROOT, stdio: "pipe" },
  );
} catch {
  // Failures are reported per check below.
}
const json = JSON.parse(readFileSync(out, "utf8")) as {
  testResults: { assertionResults: { fullName: string; status: string }[] }[];
};
const results = json.testResults.flatMap((f) => f.assertionResults);

const criteria: GateCriterion[] = gate.checks.map((c) => {
  const lines: string[] = [];
  let ok = true;
  for (const t of c.tests) {
    const hits = results.filter((r) => r.fullName.includes(t));
    const passed = hits.filter((h) => h.status === "passed").length;
    if (hits.length === 0 || passed !== hits.length) ok = false;
    lines.push(`"${t}": ${passed}/${hits.length} passed`);
  }
  return { criterion: c.criterion, status: ok ? "passed" : "failed", evidence: lines.join("; ") };
});

const md = gateMarkdown(`integrations-I${values.phase}`, criteria, gate.notes);
writeFileSync(resolve(ROOT, `docs/gates/integrations-I${values.phase}.md`), md);
console.log(md);
if (criteria.some((c) => c.status === "failed")) process.exit(1);
