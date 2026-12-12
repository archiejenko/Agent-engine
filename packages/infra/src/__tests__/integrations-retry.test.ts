import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
  type IntegrationsConfig,
  loadInfraConfig,
  loadIntegrationsConfig,
  loadKeysConfig,
  loadSourcesConfig,
  type SourcesConfig,
} from "@ae/config";
import { FakeKeyStore, FakeMcpToolClient, InMemoryQueue } from "@ae/ports";
import type { Storage } from "@ae/storage";
import { openSqliteStorage } from "@ae/storage/sqlite";
import { SourceRegistry } from "@ae/verification";
import { beforeEach, describe, expect, it } from "vitest";
import { BudgetBook, LocalBudgetPort, MapKv } from "../budget.ts";
import { setKillSwitch } from "../controls.ts";
import {
  clearSchemaCache,
  maxChargeUsd,
  pinHash,
  registerIntegrationTools,
} from "../integrations.ts";
import { KeyRing } from "../keys.ts";
import { parsePlaybook } from "../playbook.ts";
import { createTask } from "../tasks.ts";
import { ToolBlockedError, ToolRegistry } from "../tools.ts";

/**
 * Integrations I2 fix 2 (Archie, 2026-12-01): a variable-cost tool (an Apify run) is effect-recorded
 * like an external one, so a crash after the provider ran it and before its result was saved never runs
 * (and pays for) it again (rule 17). Its cap also goes to the provider as the provider's own per-run
 * maximum, in USD, rounded down. The Actor here is a TEST fixture: no Actor is approved.
 */
const SKILL = readFileSync(
  join(import.meta.dirname, "../../../../playbooks/sme_outreach/SKILL.md"),
  "utf8",
);
const infra = loadInfraConfig();
const ACTOR_SCHEMA = {
  type: "object",
  properties: {
    actor: { type: "string" },
    input: { type: "object" },
    callOptions: { type: "object" },
  },
};

/** A test-only source and Apify tool (never in the shipped config). */
function testConfigs(): { sources: SourcesConfig; integrations: IntegrationsConfig } {
  const base = loadSourcesConfig();
  const sources: SourcesConfig = {
    ...base,
    sources: [
      ...base.sources,
      {
        source_id: "apify_test_listings",
        name: "TEST Actor (fixture only)",
        market: "UK",
        region: null,
        kind: "vendor",
        tier: 3,
        lane: "paid_own_use",
        retention: "full",
        cost_model: { kind: "per_call", gbp: 0.1, assumed: true },
        freshness_target_h: 24,
        reliability: null,
        terms_url: "https://apify.com/store",
        terms_checked_at: null,
        connected_by_default: false,
      },
    ],
  };
  const raw = {
    version: 1,
    defaults: { timeout_ms: 20000, max_bytes: 524288, schema_cache_minutes: 10 },
    servers: [
      {
        server: "apify",
        transport: "mcp",
        url: "https://mcp.apify.com",
        auth: { header: "authorization", key: "APIFY_TOKEN", prefix: "Bearer " },
        tool_selection: { kind: "query", param: "tools" },
        extra_headers: {},
        source_id: "apify_test_listings",
        docs_url: "https://docs.apify.com/platform/integrations/mcp",
        docs_checked_at: "2026-12-01",
        never_allow: ["search-actors"],
        tools: [
          {
            remote_tool: "call-actor",
            name: "apify_run_test_listings",
            description: "TEST: run one fixed business-listings Actor (fixture only).",
            allowed_lanes: ["paid_own_use"],
            allowed_roles: ["researcher"],
            external: false,
            spends: true,
            rate_limit_per_min: 10,
            cost_gbp_per_call: 0.1,
            max_cost_gbp: 0.25,
            max_charge_arg: "callOptions.maxTotalChargeUsd",
            fixed_args: { actor: "test/business-listings" },
            args: { input: { type: "object", required: true, max_keys: 20 } },
            response: "json",
            schema_sha256: null as string | null,
          },
        ],
      },
    ],
  };
  return { sources, integrations: raw as unknown as IntegrationsConfig };
}

/** The test Actor's config entry (instead of non-null assertions). */
const actorTool = (c: IntegrationsConfig) => {
  const t = c.servers[0]?.tools[0];
  if (!t) throw new Error("test config has no Actor tool");
  return t;
};

let storage: Storage;
let tools: ToolRegistry;
let mcp: FakeMcpToolClient;
let runs: number;

async function setup() {
  clearSchemaCache();
  storage = await openSqliteStorage(":memory:");
  runs = 0;
  mcp = new FakeMcpToolClient({
    apify: {
      "call-actor": {
        inputSchema: ACTOR_SCHEMA,
        result: () => {
          runs++; // the Actor ran (and was paid for)
          return { runId: `run-${runs}`, status: "SUCCEEDED" };
        },
      },
    },
  });
  const t = testConfigs();
  actorTool(t.integrations).schema_sha256 = await pinHash(ACTOR_SCHEMA);
  const cfg = loadIntegrationsConfig(t.integrations, loadKeysConfig(), t.sources);
  const sources = new SourceRegistry({ storage, fetchers: {}, config: t.sources });
  await sources.sync();
  await sources.connect("apify_test_listings", "fix-2 test");
  tools = new ToolRegistry(storage, infra);
  const store = new FakeKeyStore();
  await store.put("APIFY_TOKEN", "apify-test-token-0123456789");
  tools.keys = new KeyRing(store, storage);
  tools.budget = new LocalBudgetPort(new BudgetBook(new MapKv()));
  registerIntegrationTools(tools, { storage, mcp, sources, config: cfg, usdToGbp: 0.79 });
  const playbooks = new Map([["sme_outreach", await parsePlaybook(SKILL)]]);
  const { task } = await createTask(storage, infra, playbooks, new InMemoryQueue(), {
    idempotency_key: "fix2",
    playbook: "sme_outreach",
    revenue_path: "sme_outreach",
    source_ref: "test:fix2",
    lane: "paid_own_use",
  });
  await setKillSwitch(storage, "global", false, "test");
  return task;
}

const ctx = (task: Awaited<ReturnType<typeof setup>>) => ({
  task,
  role: "researcher" as const,
  step_tools: ["apify_run_test_listings"],
});

/** Makes the next core write that saves an effect's result fail: a crash after the provider ran. */
function crashOnceAfterTheRun() {
  const core = (
    storage as unknown as {
      driver: { stores: { core: Record<string, (...a: unknown[]) => Promise<unknown>> } };
    }
  ).driver.stores.core;
  const orig = core.batch as (...a: unknown[]) => Promise<unknown>;
  core.batch = async (...a: unknown[]) => {
    if ((a[0] as { sql: string }[]).some((x) => x.sql.includes("UPDATE external_effects"))) {
      core.batch = orig;
      throw new Error("D1 unavailable");
    }
    return orig.apply(core, a);
  };
}

describe("a variable-cost run is never paid for twice (I2 fix 2, rule 17)", () => {
  let task: Awaited<ReturnType<typeof setup>>;
  beforeEach(async () => {
    task = await setup();
  });

  it("the run is recorded as an effect BEFORE it runs", async () => {
    await tools.call("apify_run_test_listings", { input: { q: "plumbers" } }, ctx(task));
    const fx = await storage.effects.forTask(task.task_id);
    expect(fx).toHaveLength(1);
    expect(fx[0]).toEqual(
      expect.objectContaining({ tool: "apify_run_test_listings", status: "done" }),
    );
  });

  it("a crash after the Actor ran: the retry is refused, the Actor ran ONCE, and the max stays counted", async () => {
    crashOnceAfterTheRun();
    await expect(
      tools.call("apify_run_test_listings", { input: { q: "plumbers" } }, ctx(task)),
    ).rejects.toThrow(/D1 unavailable/);
    expect(runs).toBe(1);
    await expect(
      tools.call("apify_run_test_listings", { input: { q: "plumbers" } }, ctx(task)),
    ).rejects.toThrow(/outcome is unknown/);
    expect(runs).toBe(1);
    expect(mcp.calls.filter((c) => c.tool === "call-actor")).toHaveLength(1);
    // One reservation only (its row moves from reserved to settled), kept at the max: we can't tell
    // what Apify charged for the run whose result was lost.
    const budget = await storage.budgetEvents.forTask(task.task_id);
    expect(budget).toHaveLength(1);
    expect(budget[0]).toEqual(expect.objectContaining({ status: "settled", actual_gbp: 0.25 }));
  });

  it("a retry after a completed run gets the first result back, without running or reserving again", async () => {
    const a = await tools.call("apify_run_test_listings", { input: { q: "roofers" } }, ctx(task));
    const b = await tools.call("apify_run_test_listings", { input: { q: "roofers" } }, ctx(task));
    expect(b.result).toEqual(a.result);
    expect(b.untrusted).toBe(true);
    expect(runs).toBe(1);
    expect(await storage.budgetEvents.forTask(task.task_id)).toHaveLength(1); // one reservation
  });

  it("a budget refusal records the effect as not happened, so a later retry may run", async () => {
    // A budget with no room (the day's global cap is used up).
    tools.budget = {
      reserve: async () => ({ ok: false as const, scope: "day:global", cap: 1, used: 1 }),
      settle: async () => ({ overrun: 0 }),
      release: async () => undefined,
    };
    await expect(
      tools.call("apify_run_test_listings", { input: { q: "x" } }, ctx(task)),
    ).rejects.toThrow(/budget/);
    expect(runs).toBe(0);
    const fx = await storage.effects.forTask(task.task_id);
    expect(fx[0]?.status).toBe("not_happened");
  });
});

describe("our cap goes to Apify as its own per-run max charge (I2 fix 2)", () => {
  let task: Awaited<ReturnType<typeof setup>>;
  beforeEach(async () => {
    task = await setup();
  });

  it("the call carries maxTotalChargeUsd = £0.25 / 0.79 rounded DOWN ($0.31), and the Actor fixed by config", async () => {
    await tools.call("apify_run_test_listings", { input: { q: "plumbers" } }, ctx(task));
    const sent = mcp.calls[0]?.args as {
      actor: string;
      callOptions: { maxTotalChargeUsd: number };
    };
    expect(sent.actor).toBe("test/business-listings");
    expect(sent.callOptions.maxTotalChargeUsd).toBe(0.31);
    expect(sent.callOptions.maxTotalChargeUsd * 0.79).toBeLessThanOrEqual(0.25);
  });

  it("the caller can't set the cap or the Actor", async () => {
    await expect(
      tools.call(
        "apify_run_test_listings",
        { input: {}, callOptions: { maxTotalChargeUsd: 100 } },
        ctx(task),
      ),
    ).rejects.toThrow(ToolBlockedError);
    await expect(
      tools.call(
        "apify_run_test_listings",
        { input: {}, actor: "someone/people-scraper" },
        ctx(task),
      ),
    ).rejects.toThrow(/fixed by config/);
    expect(runs).toBe(0);
  });

  it("USD conversion always rounds down, so Apify's cap never exceeds what we reserved", () => {
    expect(maxChargeUsd(0.5, 0.79)).toBe(0.63);
    expect(maxChargeUsd(0.79, 0.79)).toBe(1);
    expect(maxChargeUsd(1, 0.79)).toBe(1.26);
    for (let p = 1; p <= 2000; p++) {
      const gbp = p / 100;
      const usd = maxChargeUsd(gbp, 0.79);
      expect(usd * 0.79).toBeLessThanOrEqual(gbp + 1e-9);
      expect(gbp / 0.79 - usd).toBeLessThan(0.01 + 1e-9);
    }
  });

  it("a variable-cost tool with no provider cap is refused by the config check", () => {
    const t = testConfigs();
    delete (actorTool(t.integrations) as { max_charge_arg?: string }).max_charge_arg;
    expect(() => loadIntegrationsConfig(t.integrations, loadKeysConfig(), t.sources)).toThrow(
      /must pass its cap to the provider/,
    );
  });
});
