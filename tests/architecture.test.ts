import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { describe, expect, it } from "vitest";

const ROOT = join(import.meta.dirname, "..");

function walk(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    if (["node_modules", "dist", ".wrangler"].includes(name)) return [];
    const p = join(dir, name);
    return statSync(p).isDirectory() ? walk(p) : /\.(ts|tsx)$/.test(name) ? [p] : [];
  });
}

const files = [
  ...walk(join(ROOT, "apps")),
  ...walk(join(ROOT, "packages")),
  ...walk(join(ROOT, "scripts")),
]
  .map((p) => relative(ROOT, p))
  .filter((p) => !p.endsWith("worker-configuration.d.ts"));

/**
 * CLAUDE.md rule: no engine code may import the database directly. Only the storage package and the
 * composition roots (the files that wire an app together) may touch a database adapter.
 */
const ADAPTER_ALLOWED = [
  /^packages\/storage\//,
  /^apps\/api\/src\/node\.ts$/,
  /^apps\/api\/src\/worker\.ts$/,
  // The Worker's runtime entry (cron, queue consumer, Durable Object, Workflow): a composition root.
  /^apps\/api\/src\/runtime-worker\.ts$/,
  /^apps\/api\/src\/app\.test\.ts$/,
  /^apps\/agent-runner\/src\/main\.ts$/,
  /^apps\/[a-z-]+\/src\/.*\.test\.ts$/,
  /^apps\/api\/src\/gates\//,
  // Tests wire their own storage (like a composition root); engine source files may not.
  /^packages\/[a-z-]+\/src\/__tests__\//,
  /^scripts\//,
];

const DB_PATTERNS: [string, RegExp][] = [
  ["better-sqlite3", /from\s+["']better-sqlite3["']/],
  ["D1Database", /\bD1Database\b/],
  ["storage adapters", /from\s+["']@ae\/storage\/(sqlite|migrations-fs)["']/],
  ["createD1Storage / d1Driver", /\b(createD1Storage|d1Driver|sqliteDriver)\b/],
];

describe("architecture: database access only through the Storage interface", () => {
  it("finds source files to check", () => {
    expect(files.length).toBeGreaterThan(10);
  });

  for (const [label, pattern] of DB_PATTERNS) {
    it(`no ${label} outside storage and composition roots`, () => {
      const offenders = files.filter(
        (f) =>
          !ADAPTER_ALLOWED.some((a) => a.test(f)) &&
          pattern.test(readFileSync(join(ROOT, f), "utf8")),
      );
      expect(offenders).toEqual([]);
    });
  }

  it("the Worker-safe storage entry does not pull in Node-only modules", () => {
    const entry = readFileSync(join(ROOT, "packages/storage/src/index.ts"), "utf8");
    expect(entry).not.toMatch(/sqlite\.ts|migrations-fs\.ts|node:/);
  });
});

/**
 * v2 rule 14: agents can never change the safety layer. Code that agents run (playbook roles and the
 * tools they call) may not touch kill switches, spend caps or tiers, autonomy, queue pausing or owner
 * approvals. Only Archie's dashboard routes and the runner's own guardrails do that.
 */
const AGENT_FACING = [
  /^packages\/infra\/src\/playbooks\//,
  /^packages\/infra\/src\/outreach\.ts$/,
  /^packages\/infra\/src\/standard-tools\.ts$/,
  /^packages\/products\/src\/product-playbooks\.ts$/,
  /^playbooks\//,
];
const SAFETY_WRITES =
  /\b(setKillSwitch|setSpendTier|promotePlaybook|ownerApprovals|controls\.set|K\.(global|queuePaused|spendTier|autonomy|playbook))\b|\bguardrails\.(inboxes|packs|breakers)\.|\bapplyTrips\(|\bopportunities\.setStatus\(|\bsources\.(setHealth|connect|sync)\(/;

describe("v2 rule 14: agents can't change the safety layer", () => {
  it("agent-facing code never writes kill switches, caps, tiers, autonomy or approvals", () => {
    const agentFiles = files.filter(
      (f) => AGENT_FACING.some((a) => a.test(f)) && !f.includes("__tests__"),
    );
    expect(agentFiles.length).toBeGreaterThan(3);
    const offenders = agentFiles.filter((f) =>
      SAFETY_WRITES.test(readFileSync(join(ROOT, f), "utf8")),
    );
    expect(offenders).toEqual([]);
  });

  it("owner approvals are created only by the decisions path (v3 rule 18)", () => {
    const creators = files.filter(
      (f) =>
        /ownerApprovals\.add\(/.test(readFileSync(join(ROOT, f), "utf8")) &&
        !/(\.test\.ts$|__tests__|\/gates\/)/.test(f),
    );
    expect(creators).toEqual(["packages/infra/src/decisions.ts"]);
  });
});

describe("v3 rule 23: assumed numbers stay assumed", () => {
  // Scoring, targeting, learning, ledger and verification code: none of it may read the seeded ideas,
  // their hypotheses or their score history.
  const scoring = files.filter(
    (f) =>
      !/\.test\.ts$|__tests__/.test(f) &&
      (/^packages\/(opportunity|verification)\/src\//.test(f) ||
        /^packages\/infra\/src\/(ev|cohort|ledger|lift|analytics|economics|autonomy|budget|outreach|triggers|digest|crm)\.ts$/.test(
          f,
        )),
  );
  it("scoring, targeting and learning code never reads the seeded ideas sheet or hypotheses", () => {
    const offenders = scoring.filter((f) =>
      /seed-500|brain\/ideas|\bhypotheses\b|hypothesis_score_history|hypothesis_imports|ideaScore|importIdeas|ideasSheetView|from "\.\/ideas\.ts"/.test(
        readFileSync(join(ROOT, f), "utf8"),
      ),
    );
    expect(scoring.length).toBeGreaterThan(10);
    expect(offenders).toEqual([]);
  });
  it("no SQL outside the hypotheses store touches the hypotheses tables", () => {
    const sqlFiles = files.filter(
      (f) => /^packages\/storage\/src\/.*\.ts$/.test(f) && !/\.test\.ts$/.test(f),
    );
    const outside = sqlFiles.filter(
      (f) =>
        f !== "packages/storage/src/v3.ts" &&
        f !== "packages/storage/src/sql-storage.ts" &&
        f !== "packages/storage/src/placement.ts" &&
        /\bhypotheses\b|hypothesis_score_history|hypothesis_imports/.test(
          readFileSync(join(ROOT, f), "utf8"),
        ),
    );
    expect(outside).toEqual([]);
    const v3 = readFileSync(join(ROOT, "packages/storage/src/v3.ts"), "utf8");
    const start = v3.indexOf("    hypotheses: {");
    const end = v3.indexOf("    keyRegistry: {");
    const strays = [
      ...v3.matchAll(/(FROM|INTO|JOIN|UPDATE)\s+(hypotheses|hypothesis_\w+)/g),
    ].filter((m) => (m.index ?? 0) < start || (m.index ?? 0) > end);
    expect(start).toBeGreaterThan(0);
    expect(strays.map((m) => m[0])).toEqual([]);
  });
});

describe("v3 rule 20: keys are write-only and read in one place", () => {
  const src = files.filter((f) => /\.(ts|tsx)$/.test(f) && !/\.test\.tsx?$|__tests__/.test(f));
  it("only packages/infra/src/keys.ts calls KeyStore.reveal (the tool registry's injection point)", () => {
    const callers = src.filter(
      (f) =>
        f !== "packages/ports/src/keys.ts" &&
        /\.reveal\(/.test(readFileSync(join(ROOT, f), "utf8")),
    );
    expect(callers).toEqual(["packages/infra/src/keys.ts"]);
  });
  it("Worker code never reads a catalogue key straight from its environment", () => {
    const names = (
      JSON.parse(readFileSync(join(ROOT, "packages/config/src/keys.json"), "utf8")) as {
        keys: { name: string }[];
      }
    ).keys.map((k) => k.name);
    const offenders = src
      .filter((f) => f.startsWith("apps/api/src/"))
      .flatMap((f) => {
        const t = readFileSync(join(ROOT, f), "utf8");
        return names
          .filter((n) => new RegExp(`(vars|env)\\)?\\.${n}\\b`).test(t))
          .map((n) => `${f}: ${n}`);
      });
    expect(offenders).toEqual([]);
  });
  it("the key registry table has no value column", () => {
    const sql = readFileSync(
      join(ROOT, "packages/storage/migrations/core/0017_v3_keys.sql"),
      "utf8",
    );
    expect(/\bvalue\b|ciphertext/i.test(sql.replace(/--.*$/gm, ""))).toBe(false);
  });
});

describe("planner eval isolation (rule 13: the proposer never grades itself)", () => {
  it("the planner's code can't read or write the eval set", () => {
    for (const f of ["apps/agent-runner/src/planner.ts", "apps/agent-runner/src/fake-planner.ts"]) {
      const src = readFileSync(join(ROOT, f), "utf8");
      expect(src, f).not.toMatch(/evals\//);
      expect(src, f).not.toMatch(/node:fs|from "fs"/);
    }
  });
});

describe("v4 Phase 2: the guardrail layer is deterministic and separate from the agents", () => {
  const guard = files.filter(
    (f) => /^packages\/guardrails\/src\//.test(f) && !f.includes("__tests__"),
  );
  it("guardrail code never reaches a model or the agent layer", () => {
    expect(guard.length).toBeGreaterThan(5);
    const offenders = guard.filter((f) =>
      /from "@ae\/(ports|infra|agent-runner|graph)|anthropic|gemini|ModelClient/.test(
        readFileSync(join(ROOT, f), "utf8"),
      ),
    );
    expect(offenders).toEqual([]);
  });
  it("agent-facing code never writes guardrail state (inbox limits, packs, breaker trips, source health)", () => {
    const agentFiles = files.filter(
      (f) => AGENT_FACING.some((a) => a.test(f)) && !f.includes("__tests__"),
    );
    const offenders = agentFiles.filter((f) =>
      /\bguardrails\.(inboxes|packs|breakers)\.|\bapplyTrips\(|\bsources\.(setHealth|connect|sync)\(/.test(
        readFileSync(join(ROOT, f), "utf8"),
      ),
    );
    expect(offenders).toEqual([]);
  });
});

describe("CODEOWNERS covers the safety layer (rule 14)", () => {
  it("every safety path has an owner", () => {
    const co = readFileSync(join(ROOT, ".github/CODEOWNERS"), "utf8");
    for (const p of [
      "/packages/guardrails/",
      "/packages/config/src/guardrails.json",
      "/packages/config/src/market-packs.json",
      "/packages/infra/src/tools.ts",
      "/packages/infra/src/budget.ts",
      "/packages/infra/src/controls.ts",
      "/packages/infra/src/autonomy.ts",
      "/packages/graph/src/compiler.ts",
      "/evals/",
      "/tests/architecture.test.ts",
      "/.github/",
      // Stage 1d of docs/live-cutover.md: decisions, contracts, every config file, migrations.
      "/packages/infra/src/decisions.ts",
      "/packages/contracts/",
      "/packages/config/src/*.json",
      "/packages/storage/migrations/",
      // Data retention: what gets wiped, and what never is.
      "/packages/infra/src/retention.ts",
      "/packages/storage/src/retention.ts",
      "/packages/config/src/retention.ts",
      // Erasure: the suppression conversion, the claim redaction and the keyed-hash check.
      "/packages/infra/src/erasure.ts",
      "/packages/storage/src/erasure.ts",
      "/packages/storage/src/erasure-hash.ts",
      // Integrations I1: which outside tools exist, what they may do, and the transport's limits.
      "/packages/config/src/integrations.json",
      // Departments plan: specs set autonomy and spend; only Archie changes them.
      "/departments/",
      "/packages/config/src/departments.ts",
      "/packages/infra/src/integrations.ts",
      "/packages/infra/src/integration-parsers.ts",
      "/packages/ports/src/mcp.ts",
      "/packages/ports/src/mcp-real.ts",
      // v4 Phase 3: the send path, the email provider and the node env guard
      "/packages/config/src/smartlead.json",
      "/packages/ports/src/smartlead.ts",
      "/packages/nodes/src/email-provider.ts",
      "/packages/nodes/src/send.ts",
      // v4 Phase 4: signing, the graph → send bindings, the opportunity compiler and grammar
      "/packages/infra/src/opportunity-contract.ts",
      "/packages/nodes/src/graph-bindings.ts",
      "/packages/opportunity/src/compile-config.ts",
      "/packages/opportunity/src/expr.ts",
      "/packages/opportunity/src/sales-link.ts",
      "/packages/opportunity/src/lifecycle.ts",
      // Core build Phase 3: the Telegram policy's config, the night deadlines and the channel itself
      "/packages/config/src/telegram.json",
      "/packages/config/src/decisions.json",
      "/packages/infra/src/telegram/",
      "/packages/ports/src/telegram.ts",
      // v4 Phase 4b: hosting compiled opportunity graphs and the opportunity draft card
      "/packages/infra/src/graph-runtime.ts",
      "/packages/infra/src/opportunity-draft.ts",
      "/packages/nodes/src/opportunity-host.ts",
      "/packages/config/src/lifecycle.json",
      // v4 Phase 4c: sales linked to opportunities
      "/packages/config/src/sales-link.json",
      "/packages/storage/src/v4sales.ts",
      // Archie's 4c conditions: the public host gate, rate limit and the pre-deploy Access check
      "/apps/api/src/public-host.ts",
      "/apps/api/src/access-check.ts",
      "/scripts/check-access.ts",
      "/packages/config/src/allocator.json",
      "/packages/opportunity/src/allocate.ts",
      "/packages/opportunity/src/portfolio.ts",
      "/packages/infra/src/ladder.ts",
      "/packages/infra/src/allocation.ts",
      "/packages/infra/src/ladder-job.ts",
      "/packages/infra/src/spot-check.ts",
      "/packages/storage/src/v4p5.ts",
      "/packages/nodes/src/types.ts",
      "/packages/nodes/src/registry.ts",
      // v4 Phase 4: the one suppression function, the hostile-reply rules and the Postmaster card
      "/packages/nodes/src/suppress.ts",
      "/packages/nodes/src/handle-reply.ts",
      "/packages/infra/src/suppress-port.ts",
      "/packages/infra/src/postmaster.ts",
      "/packages/nodes/src/real-evals.ts",
      "/packages/nodes/src/eval-record.generated.ts",
      "/scripts/eval-record.ts",
    ])
      expect(co, p).toMatch(
        new RegExp(`^${p.replace(/[.*+?^${}()|[\]\\/]/g, "\\$&")}\\s+@\\S+`, "m"),
      );
  });
});

describe("integrations: no tool is ever taken from a server's own list (I1)", () => {
  it("only the MCP adapter reads a server's tool list, and only to read one pinned schema", () => {
    const readers = files.filter(
      (f) =>
        !/\.test\.ts$|__tests__|^tests\//.test(f) &&
        /\.listTools\(/.test(readFileSync(join(ROOT, f), "utf8")),
    );
    expect(readers).toEqual(["packages/ports/src/mcp-real.ts"]);
  });
  it("integration tools are registered in one place, from integrations.json", () => {
    const callers = files.filter(
      (f) =>
        !/\.test\.ts$|__tests__|^tests\//.test(f) &&
        /registerIntegrationTools\(/.test(readFileSync(join(ROOT, f), "utf8")) &&
        f !== "packages/infra/src/integrations.ts",
    );
    expect(callers).toEqual(["apps/agent-runner/src/service.ts"]);
  });
});

describe("v4 Phase 4: one suppression function (Archie, 2026-12-02)", () => {
  /** The only file that may write either suppression list. Storage defines them; tests may seed them. */
  const ALLOWED = [
    /^packages\/nodes\/src\/suppress\.ts$/,
    /^packages\/storage\//,
    /__tests__\//,
    /\.test\.tsx?$/,
  ];
  it("no code outside suppress() writes the suppression list directly", () => {
    const offenders = files
      .filter((f) => !ALLOWED.some((a) => a.test(f)))
      .filter((f) =>
        /\.suppressions?\.add\(|INSERT[^"'`]*INTO\s+(guardrail_)?suppression/i.test(
          readFileSync(join(ROOT, f), "utf8"),
        ),
      );
    expect(offenders).toEqual([]);
  });
  it("every surface that suppresses gets the one function (reply handling, letters, webhooks, dashboard)", () => {
    const read = (f: string) => readFileSync(join(ROOT, f), "utf8");
    expect(read("packages/infra/src/outreach.ts")).toMatch(/suppress: SuppressFn/);
    expect(read("packages/infra/src/playbooks/sme_letter.ts")).toMatch(/suppress: SuppressFn/);
    expect(read("packages/nodes/src/email-provider.ts")).toMatch(/suppress: SuppressFn/);
    expect(read("apps/api/src/app.ts")).toMatch(/makeSuppressor\(/);
    expect(read("apps/api/src/app.ts")).toMatch(/app\.post\("\/api\/suppressions"/);
  });
});

describe("v4 sales linked to opportunities (Archie's precondition for distribute)", () => {
  /** Only the sales-link code writes a payment; storage defines the ledgers; tests may seed them. */
  const ALLOWED = [
    /^packages\/opportunity\/src\/sales-link\.ts$/,
    /^packages\/storage\//,
    /__tests__\//,
    /\.test\.tsx?$/,
  ];
  const read = (f: string) => readFileSync(join(ROOT, f), "utf8");
  it("no code writes a payment except through recordPayment / recordSale", () => {
    const offenders = files
      .filter((f) => !ALLOWED.some((a) => a.test(f)))
      .filter((f) =>
        /\.ledger\.record\(|\.sales\.add\(|INSERT[^"'`]*INTO\s+(payments_ledger|opportunity_sales)/i.test(
          read(f),
        ),
      );
    expect(offenders).toEqual([]);
  });
  it("every payment entry point records through it (claim checkout, renewal, refund, products, x402)", () => {
    const claim = read("packages/infra/src/claim.ts");
    expect(claim.match(/recordPayment\(/g)?.length).toBe(2);
    expect(claim).toMatch(/recordSale\(/);
    expect(read("packages/products/src/stripe-events.ts")).toMatch(/recordPayment\(/);
    expect(read("apps/api/src/x402-route.ts")).toMatch(/recordPayment\(/);
  });
  it("the lifecycle's money comes from linked sales, never the opportunity row", () => {
    const lc = read("packages/opportunity/src/lifecycle.ts");
    expect(lc).toMatch(/paid: linked\.paid/);
    expect(lc).toMatch(/revenue_gbp: linked\.revenue_gbp/);
    expect(lc).not.toMatch(/revenue_gbp: row\.revenue_gbp/);
  });
});

describe("outbound Phase 3: no lead is touched outside an approved campaign (PLAN-outbound.md §7)", () => {
  const read = (f: string) => readFileSync(join(ROOT, f), "utf8");
  const TESTS = [
    /__tests__\//,
    /\.test\.tsx?$/,
    /^apps\/api\/src\/gates\//,
    /^apps\/agent-runner\/src\/gates\//,
  ];
  const outside = (allowed: RegExp[], pattern: RegExp) =>
    files.filter((f) => !allowed.some((a) => a.test(f))).filter((f) => pattern.test(read(f)));

  it("allocations are created only from Archie's approved plan (infra/outbound-plan.ts)", () => {
    expect(
      outside(
        [/^packages\/storage\//, /^packages\/infra\/src\/outbound-plan\.ts$/, ...TESTS],
        /campaignAllocations\.createApproved\(/,
      ),
    ).toEqual([]);
  });

  it("allocation state moves only in send@1, the plan path, the pull queue and the test helper", () => {
    expect(
      outside(
        [
          /^packages\/storage\//,
          /^packages\/nodes\/src\/send\.ts$/,
          // Outbound Phase 5: the pull queue moves approved → queued → enriched | held, after the gate.
          /^packages\/nodes\/src\/queue\.ts$/,
          /^packages\/infra\/src\/outbound-plan\.ts$/,
          /^packages\/infra\/src\/testing-allocations\.ts$/,
          ...TESTS,
        ],
        /campaignAllocations\.setState\(/,
      ),
    ).toEqual([]);
  });

  it("the test allocation and plan-seeding helpers are used only by tests, gates and evals", () => {
    expect(
      outside(
        [
          /^packages\/infra\/src\/testing-allocations\.ts$/,
          /^packages\/infra\/src\/index\.ts$/,
          /^packages\/nodes\/src\/testing\.ts$/,
          /^packages\/nodes\/src\/evals\.ts$/,
          ...TESTS,
        ],
        /\ballocateForTest\b|\ballocateTestBusinesses\b|\bseedPlanCells\b/,
      ),
    ).toEqual([]);
  });

  it("no SQL outside the storage package writes campaign_allocations", () => {
    expect(
      outside(
        [/^packages\/storage\//, ...TESTS],
        /(INSERT[^"'`]*INTO|UPDATE)\s+campaign_allocations/i,
      ),
    ).toEqual([]);
  });

  it("every entry point checks the gate (registry, runner, graph entry, send@1, touch start)", () => {
    expect(read("packages/infra/src/tools.ts")).toMatch(/checkAllocation\(/);
    expect(read("packages/infra/src/runner.ts")).toMatch(/assertAllocated\(/);
    expect(read("packages/nodes/src/send.ts")).toMatch(/checkAllocation\(/);
    expect(read("packages/nodes/src/graph-bindings.ts")).toMatch(/allocation_gate/);
    expect(read("apps/agent-runner/src/service.ts")).toMatch(/checkAllocation\(/);
    expect(read("packages/opportunity/src/compile-config.ts")).toMatch(
      /entry: "allocation"|"allocation"/,
    );
  });
});

describe("outbound Phase 4: the three origins (PLAN-outbound.md §4)", () => {
  const read = (f: string) => readFileSync(join(ROOT, f), "utf8");
  const TESTS = [
    /__tests__\//,
    /\.test\.tsx?$/,
    /^apps\/api\/src\/gates\//,
    /^apps\/agent-runner\/src\/gates\//,
  ];
  const outside = (allowed: RegExp[], pattern: RegExp) =>
    files.filter((f) => !allowed.some((a) => a.test(f))).filter((f) => pattern.test(read(f)));

  it("only icp_research and list_build call the Gemini port (decision D3)", () => {
    expect(
      outside(
        [/^packages\/nodes\/src\/(icp-research|list-build)\.ts$/, ...TESTS],
        /\.gemini\.complete\(/,
      ),
    ).toEqual([]);
  });

  it("the grounded nodes hold no registry tool: they can read, never act", () => {
    for (const f of ["packages/nodes/src/icp-research.ts", "packages/nodes/src/list-build.ts"])
      expect(read(f)).not.toMatch(/\btools\.call\(|ToolRegistry/);
    expect(read("packages/nodes/src/types.ts")).toMatch(
      /interface GroundedEnv extends NodeEnv \{\s*gemini: ModelClient;\s*web\?: WebFetcher;\s*meter\?: CostMeter;\s*\}/,
    );
  });

  it("research is queued only by Archie's recorded answer (infra/decisions.ts) or run by the node itself", () => {
    expect(
      outside(
        [
          /^packages\/storage\//,
          /^packages\/infra\/src\/decisions\.ts$/,
          /^packages\/nodes\/src\/icp-research\.ts$/,
          ...TESTS,
        ],
        /offerResearch\.create\(/,
      ),
    ).toEqual([]);
  });

  it("origin rows are written only by the shared resolver, the mapper and the signal cross-feed", () => {
    expect(
      outside(
        [
          /^packages\/storage\//,
          /^packages\/nodes\/src\/(origins|map-cell)\.ts$/,
          /^packages\/nodes\/src\/testing\.ts$/,
          ...TESTS,
        ],
        /origins\.addMany\(/,
      ),
    ).toEqual([]);
  });
});

describe("outbound Phase 5: send rules, contacts and reports (PLAN-outbound.md §8–§10)", () => {
  const read = (f: string) => readFileSync(join(ROOT, f), "utf8");
  const PHASE5 = ["contacts", "report", "next-best-offer", "queue"].map(
    (n) => `packages/nodes/src/${n}.ts`,
  );

  it("the send-rule nodes never call a model (deterministic, rule 4)", () => {
    for (const f of PHASE5)
      expect(read(f)).not.toMatch(/\.model\.|\.gemini\.|ModelClient|\bcomplete\(|batch\.submit/);
  });

  it("only contacts_find, verify_email and report get the tools env; the registry says so", () => {
    const reg = read("packages/nodes/src/registry.ts");
    const toolsNodes = [...reg.matchAll(/"([a-z_]+)@\d+":\s*\{[^}]*env:\s*"tools"/g)].map(
      (m) => m[1],
    );
    expect(toolsNodes.sort()).toEqual(["contacts_find", "report", "verify_email"]);
  });

  it("report checks the gate, then verify, then the comply pre-check, before it reads a page", () => {
    const r = read("packages/nodes/src/report.ts");
    const at = (p: string) => r.indexOf(p);
    expect(at("checkAllocation(")).toBeGreaterThan(-1);
    expect(at("checkAllocation(")).toBeLessThan(at('verify_result !== "valid"'));
    expect(at('verify_result !== "valid"')).toBeLessThan(at("precheckContact("));
    expect(at("precheckContact(")).toBeLessThan(at("web.fetch("));
  });

  it("every per-business paid tool is capped and needs an allocation", () => {
    const cfg = JSON.parse(read("packages/config/src/integrations.json")) as {
      servers: {
        tools: {
          name: string;
          spends?: boolean;
          max_cost_gbp?: number;
          requires_allocation?: string;
        }[];
      }[];
    };
    const tools = cfg.servers.flatMap((s) => s.tools);
    for (const name of ["people_email_find", "verify_email"]) {
      const t = tools.find((x) => x.name === name);
      expect(t?.max_cost_gbp, name).toBeGreaterThan(0);
      expect(t?.requires_allocation, name).toBeTruthy();
    }
  });

  it("a catch-all or unknown address is never sendable (code, not config)", () => {
    const sets = [...read("packages/nodes/src/contacts.ts").matchAll(/\bsendable:\s*([^,\n]+)/g)]
      .map((m) => (m[1] as string).trim())
      .filter((v) => v !== "boolean;");
    expect(sets.length).toBeGreaterThan(0);
    for (const v of sets) expect(v).toMatch(/^false$|=== "valid"$/);
  });
});

describe("outbound Phase 6: send and reply (PLAN-outbound.md §9)", () => {
  const read = (f: string) => readFileSync(join(ROOT, f), "utf8");

  it("send@1 refuses a named-person touch without an LIA before the gate or any call", () => {
    const s = read("packages/nodes/src/send.ts");
    const lia = s.indexOf('"named_without_lia"');
    expect(lia).toBeGreaterThan(-1);
    expect(lia).toBeLessThan(s.indexOf("checkAllocation("));
    expect(lia).toBeLessThan(s.indexOf('tools.call(\n      "send_email"'));
  });

  it("the reply agent and customer code never send or spend: no registry call, no send tool", () => {
    for (const f of [
      "packages/nodes/src/reply-agent.ts",
      "packages/nodes/src/customers.ts",
      "packages/nodes/src/outbound-send.ts",
    ])
      expect(read(f)).not.toMatch(/\btools\.call\(|send_email|ToolRegistry/);
  });

  it("a pricing question is checked before the answer model is called", () => {
    const r = read("packages/nodes/src/reply-agent.ts");
    const fn = r.slice(r.indexOf("export async function answerReplyNode"));
    expect(fn.indexOf("isPricingException(")).toBeGreaterThan(-1);
    expect(fn.indexOf("isPricingException(")).toBeLessThan(fn.indexOf("model.complete("));
  });

  it("an answer is all-or-nothing: every sentence goes through checkSentence", () => {
    expect(read("packages/nodes/src/reply-agent.ts")).toMatch(
      /for \(const s of parsed\.sentences\) \{\s*const why = checkSentence\(s, brief\);\s*if \(why\) return done\(\{ action: "to_archie"/,
    );
  });

  it("send capacity uses the sender's own inbox rule (one rule, not two)", () => {
    expect(read("packages/nodes/src/outbound-send.ts")).toMatch(/inboxLimits\(/);
  });

  it("every suppression holds the waiting lead (the one suppression function calls holdSuppressed)", () => {
    expect(read("packages/nodes/src/suppress.ts")).toMatch(/holdSuppressed\(/);
  });

  it("cross-sells are logged only through recordCrossSell (which checks the 60-day window)", () => {
    const offenders = files
      .filter(
        (f) =>
          !/^packages\/storage\//.test(f) &&
          f !== "packages/nodes/src/customers.ts" &&
          !/__tests__\/|\.test\.tsx?$/.test(f),
      )
      .filter((f) => /\.addCrossSell\(|INSERT[^"'`]*INTO\s+cross_sell_log/i.test(read(f)));
    expect(offenders).toEqual([]);
  });
});

describe("outbound Phase 7: the cockpit (PLAN-outbound.md §11 Phase 7)", () => {
  const read = (f: string) => readFileSync(join(ROOT, f), "utf8");

  it("the cockpit routes only read: no POST, PUT, PATCH or DELETE (cards resolve only via /decide)", () => {
    const r = read("apps/api/src/cockpit-routes.ts");
    expect(r).not.toMatch(/app\.(post|put|patch|delete)\(/);
    expect(r).not.toMatch(/\bdecide\(|setState\(/);
  });

  it("the cockpit figures never call a model, a tool or move an allocation", () => {
    const c = read("packages/nodes/src/cockpit.ts");
    expect(c).not.toMatch(/\.complete\(|tools\.call\(|ToolRegistry|setState\(|send_email/);
  });

  it("the dashboard's new screens answer nothing: no decide call, they link to Needs you", () => {
    for (const f of ["apps/dashboard/src/Missions.tsx"]) {
      const s = read(f);
      // No request that writes, and no decide helper: comments may name the /decide path.
      expect(s).not.toMatch(/method:\s*"POST"|from "\.\/decide\.ts"|postJson\(/);
    }
    expect(read("apps/dashboard/src/Missions.tsx")).toMatch(/#\/more\/home\?tab=queue/);
  });

  it("a held card's answer moves allocations only in the plan module (the allocation allowlist)", () => {
    const d = read("packages/infra/src/decisions.ts");
    expect(d).toMatch(/case "outbound_held":[\s\S]*?applyHeldAnswer\(/);
    expect(read("packages/infra/src/outbound-plan.ts")).toMatch(
      /export async function applyHeldAnswer[\s\S]*?if \(o\.defaulted \|\| option !== "release" \|\| !o\.approvalId\) return/,
    );
  });

  it("the holdout never reaches a cockpit view: every cockpit touch query excludes it", () => {
    const s = read("packages/storage/src/outbound.ts");
    const block = s.slice(s.indexOf("outboundCockpit: {"), s.indexOf("touchHistory: {"));
    const touchQueries = block.match(/FROM touches t[^`]*/g) ?? [];
    expect(touchQueries.length).toBeGreaterThan(0);
    for (const q of touchQueries) expect(q).toMatch(/holdout = 0/);
    const replyQueries = block.match(/FROM replies r[^`]*/g) ?? [];
    for (const q of replyQueries) expect(q).toMatch(/holdout = 0/);
  });
});

describe("outbound D10/D11: business-controlled domains, letters and the named switch (2026-12-07)", () => {
  const read = (f: string) => readFileSync(join(ROOT, f), "utf8");

  it("the domain rule, the named switch and the letter node never call a model", () => {
    for (const f of [
      "packages/infra/src/controlled-domain.ts",
      "packages/nodes/src/named-switch.ts",
      "packages/nodes/src/outbound-letter.ts",
    ])
      expect(read(f)).not.toMatch(/\.complete\(|ModelClient|batchComplete/);
  });

  it("a letter goes out only through prepare_letter, behind the allocation gate", () => {
    const l = read("packages/nodes/src/outbound-letter.ts");
    const calls = [...l.matchAll(/tools\.call\(\s*"([a-z_]+)"/g)].map((m) => m[1]);
    expect(calls).toEqual(["prepare_letter"]);
    expect(read("packages/infra/src/playbooks/sme_letter.ts")).toMatch(
      /requires_allocation: "letter"/,
    );
  });

  it("send_email re-reads the business-controlled domains and the named switch itself (never trusts the caller)", () => {
    const o = read("packages/infra/src/outreach.ts");
    expect(o).toMatch(/await controlledDomains\(storage, businessId/);
    expect(o).toMatch(/if \(!rules\.lia_ref\) return "no LIA reference"/);
    expect(o).toMatch(/if \(o\.noticeStatus !== 200\)/);
  });
});

describe("browser tests are capped, never retried (Archie, 2026-12-07)", () => {
  const config = readFileSync(join(ROOT, "vitest.config.ts"), "utf8");
  const listed = [
    ...(config.match(/BROWSER_TESTS = \[([\s\S]*?)\]/)?.[1] ?? "").matchAll(/"([^"]+)"/g),
  ].map((m) => m[1]);

  it("every test file that starts a browser is in the capped browser project", () => {
    const usesBrowser = [
      ...walk(join(ROOT, "tests")),
      ...walk(join(ROOT, "apps")),
      ...walk(join(ROOT, "packages")),
    ]
      .map((p) => relative(ROOT, p))
      .filter((p) => p.endsWith(".test.ts") && p !== "tests/architecture.test.ts")
      .filter((p) =>
        /from "playwright"|require\("playwright"\)|@playwright\//.test(
          readFileSync(join(ROOT, p), "utf8"),
        ),
      );
    expect(usesBrowser.length).toBeGreaterThan(0);
    expect(usesBrowser.filter((p) => !listed.includes(p))).toEqual([]);
  });

  it("the browser project runs one file at a time, after the rest, and nothing is retried", () => {
    expect(config).toMatch(/BROWSER_MAX_WORKERS = 1;/);
    expect(config).toMatch(/maxWorkers: BROWSER_MAX_WORKERS/);
    expect(config).toMatch(/name: "browser"[\s\S]*groupOrder: 1/);
    expect(config).not.toMatch(/\bretry\s*:/);
    const pkg = readFileSync(join(ROOT, "package.json"), "utf8");
    expect(pkg).not.toMatch(/--retry/);
  });
});

/**
 * Core build Phase 1: a ticket's status changes only through the ticket state machine. Only
 * packages/infra/src/tickets.ts may call `tickets.applyTransition`, and no SQL outside the storage
 * module for tickets may write the `tickets` table's status.
 */
describe("tickets move only through the state machine", () => {
  const src = files.filter((f) => !/__tests__\/|\.test\.ts$/.test(f));
  it("only infra/tickets.ts calls applyTransition", () => {
    const callers = src.filter(
      (f) =>
        /tickets\.applyTransition\s*\(/.test(readFileSync(join(ROOT, f), "utf8")) &&
        f !== "packages/infra/src/tickets.ts",
    );
    expect(callers).toEqual([]);
  });
  it("no SQL outside storage/tickets.ts writes tickets.status", () => {
    const writers = src.filter(
      (f) =>
        /UPDATE\s+tickets\s+SET[^`"']*\bstatus\s*=/i.test(readFileSync(join(ROOT, f), "utf8")) &&
        f !== "packages/storage/src/tickets.ts",
    );
    expect(writers).toEqual([]);
  });
});

/**
 * Review fix 1+2 (2026-12-14): every model call (Claude, Gemini, the Batch API) and every paid tool goes
 * through ONE guarded gateway (packages/infra/src/spend-gateway.ts) that holds its worst case against
 * the global cap, its ticket or system budget and its agent cap before the call runs. These checks fail
 * if new code builds a real model or paid client somewhere else, meters a model without guarding it, or
 * calls a model from a file nobody has reviewed.
 */
describe("spend: one gateway for every model and paid call (review fix 1+2)", () => {
  const src = files.filter((f) => !/__tests__\/|\.test\.ts$/.test(f));
  const text = (f: string) => readFileSync(join(ROOT, f), "utf8");
  // Hand-run scripts and gate harnesses wire their own clients (with fake fetches or by hand); the
  // ports package defines the clients.
  const HAND_RUN = [/^scripts\//, /^apps\/api\/src\/gates\//, /^apps\/agent-runner\/src\/gates\//];

  it("real model and paid clients are built only in the composition files that hand them to the gateway or the tool registry", () => {
    const RAW =
      /new\s+(AnthropicModelClient|AnthropicBatchModel|GeminiModelClient|GeminiBatchModel|TregClient|NeverBounceClient|RoutingRestClient|HttpMcpToolClient)\b/;
    const ALLOWED = [
      /^packages\/ports\/src\//,
      // The Worker's wiring: the model goes into AgentService (which wraps it in the gateway), the
      // batch client into runModelBatches (holds per item), MCP and REST clients into the tool
      // registry (holds per paid call), Gemini into jobs.ts (gateway.model).
      /^apps\/api\/src\/runtime-worker\.ts$/,
      /^apps\/api\/src\/outbound-clients\.ts$/,
      // Builds extractor clients for compare-extractors.ts (hand-run); no runtime caller (checked below).
      /^packages\/verification\/src\/sources\/website\/models\.ts$/,
      ...HAND_RUN,
    ];
    expect(src.filter((f) => !ALLOWED.some((a) => a.test(f)) && RAW.test(text(f)))).toEqual([]);
  });

  it("websiteExtractorModels has no runtime caller", () => {
    const callers = src.filter(
      (f) =>
        /websiteExtractorModels\s*\(/.test(text(f)) &&
        f !== "packages/verification/src/sources/website/models.ts" &&
        !HAND_RUN.some((a) => a.test(f)),
    );
    expect(callers).toEqual([]);
  });

  it("only the gateway meters or guards a model (no metered-but-unguarded path)", () => {
    const ALLOWED = [
      "packages/infra/src/spend-gateway.ts",
      "packages/verification/src/metered-model.ts", // the definitions
      // The website pipeline (hand-run, `ingestWebsites`: no Worker job calls it; verification can't
      // depend on infra). It checks the daily caps itself before it runs.
      "packages/verification/src/sources/website/pipeline.ts",
    ];
    const offenders = src.filter(
      (f) =>
        /\b(meteredModel|guardedModel)\s*\(/.test(text(f)) &&
        !ALLOWED.includes(f) &&
        !HAND_RUN.some((a) => a.test(f)),
    );
    expect(offenders).toEqual([]);
    const pipelineCallers = src.filter(
      (f) =>
        /\bingestWebsites\s*\(/.test(text(f)) &&
        f !== "packages/verification/src/sources/website/pipeline.ts" &&
        !HAND_RUN.some((a) => a.test(f)),
    );
    expect(pipelineCallers).toEqual([]);
  });

  it("the service, the runner and the Gemini jobs wrap their model in the gateway; nothing runs unreserved", () => {
    expect(text("apps/agent-runner/src/service.ts")).toMatch(
      /this\.model\s*=\s*this\.gateway\.model\(/,
    );
    expect(text("packages/infra/src/runner.ts")).toMatch(/new SpendGateway\(/);
    expect(text("packages/infra/src/runner.ts")).not.toMatch(/\b(meteredModel|guardedModel)\b/);
    expect(text("apps/agent-runner/src/jobs.ts")).toMatch(/gateway\.model\(g\)/);
    // Paid tools: the registry holds through the gateway before a priced call.
    expect(text("packages/infra/src/tools.ts")).toMatch(/new SpendGateway\(/);
  });

  it("only model-jobs.ts submits Batch API work (each item is held before it goes)", () => {
    const submitters = src.filter(
      (f) =>
        /\.submit\s*\(/.test(text(f)) &&
        !/^packages\/ports\/src\//.test(f) &&
        f !== "packages/infra/src/model-jobs.ts" &&
        !HAND_RUN.some((a) => a.test(f)),
    );
    expect(submitters).toEqual([]);
  });

  it("every file that calls a model's complete() is on the reviewed list (each takes a gateway model)", () => {
    // Reviewed 2026-12-14. Each receives its model from AgentService (gateway), from a gateway made in
    // the same file, or from a caller that passes one; adding a file here means checking that again.
    const REVIEWED = new Set([
      "apps/agent-runner/src/planner.ts", // service.gateway.model, mode planner, system "planner"
      "packages/opportunity/src/explain.ts", // service.model; system "lead_explain"
      "packages/verification/src/metered-model.ts", // the meter itself (inside the gateway)
      "packages/verification/src/sources/website/ingest.ts", // system "website_extract"
      "packages/nodes/src/reply-agent.ts", // service.model; system "replies" (hourly cap)
      "packages/nodes/src/handle-reply.ts", // service.model; system "replies" (hourly cap)
      "packages/nodes/src/icp-research.ts", // jobs.ts gateway.model(gemini)
      "packages/nodes/src/list-build.ts", // jobs.ts gateway.model(gemini)
      "packages/nodes/src/evals.ts", // node evals (hand-run scripts/eval-nodes.ts)
      "packages/ports/src/model.ts", // FakeBatchModel answering with its fake model
      "packages/infra/src/idea-cards.ts", // service.model; system "idea_questions"
      "packages/infra/src/telegram/ask.ts", // SpendGateway in the same file
      "packages/infra/src/watcher/explain.ts", // SpendGateway in the same file
      "packages/infra/src/keys.ts", // keyedModel: the key-injecting layer under the gateway
      "packages/infra/src/playbooks/sme_outreach.ts", // ctx.model = the runner's gateway model
      "packages/infra/src/playbooks/sme_letter.ts", // ctx.model = the runner's gateway model
      "packages/infra/src/playbooks/post_reply.ts", // ctx.model = the runner's gateway model
      "packages/infra/src/claim.ts", // workflows: service.model; system "workflows"
      "packages/infra/src/spend-gateway.ts", // the gateway
    ]);
    const callers = src.filter(
      (f) =>
        /\.complete\s*\(\s*(\{|[a-z][A-Za-z]*\b|scrub\()/.test(text(f)) &&
        /\bModel(Client|Request)\b|prompt_id/.test(text(f)) &&
        !HAND_RUN.some((a) => a.test(f)) &&
        !/^apps\/dashboard\//.test(f),
    );
    expect(callers).toContain("apps/agent-runner/src/planner.ts"); // the scan finds real callers
    expect(callers.filter((f) => !REVIEWED.has(f))).toEqual([]);
  });
});

describe("review fix 5: the acting user comes from the verified Access token only", () => {
  it("no code reads the cf-access-authenticated-user-email header", () => {
    const bad = files
      .filter((f) => !/\.test\.ts$/.test(f))
      .filter((f) =>
        /cf-access-authenticated-user-email/i.test(readFileSync(join(ROOT, f), "utf8")),
      );
    expect(bad).toEqual([]);
  });
  it("accessEmail is set in one place: requireAccess, after checking the owner's email", () => {
    const setters = files
      .filter((f) => !/\.test\.ts$/.test(f))
      .filter((f) => /set\(\s*"accessEmail"/.test(readFileSync(join(ROOT, f), "utf8")));
    expect(setters).toEqual(["apps/api/src/access.ts"]);
    const src = readFileSync(join(ROOT, "apps/api/src/access.ts"), "utf8");
    expect(src.indexOf("not_owner")).toBeGreaterThan(0);
    expect(src.indexOf("not_owner")).toBeLessThan(src.indexOf('c.set("accessEmail"'));
  });
});
