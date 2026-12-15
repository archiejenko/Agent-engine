import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
  type IntegrationsConfig,
  loadInfraConfig,
  loadIntegrationsConfig,
  loadKeysConfig,
  loadSourcesConfig,
  rawConfig,
} from "@ae/config";
import { ToolRegistration } from "@ae/contracts";
import {
  cappedFetch,
  FakeKeyStore,
  FakeMcpToolClient,
  InMemoryQueue,
  McpToolError,
  toolResultToJson,
} from "@ae/ports";
import type { Storage } from "@ae/storage";
import { openSqliteStorage } from "@ae/storage/sqlite";
import { fetchKey, SourceRegistry } from "@ae/verification";
import { beforeEach, describe, expect, it } from "vitest";
import { BudgetBook, LocalBudgetPort, MapKv } from "../budget.ts";
import { setKillSwitch } from "../controls.ts";
import {
  clearSchemaCache,
  pinHash,
  pinServer,
  registerIntegrationTools,
  serverHeaders,
  serverUrl,
} from "../integrations.ts";
import { KeyRing } from "../keys.ts";
import { parsePlaybook } from "../playbook.ts";
import { createTask } from "../tasks.ts";
import { ToolBlockedError, ToolRegistry } from "../tools.ts";
import { ACME_PAGE, EXA_FETCH_SCHEMA, EXA_SEARCH_SCHEMA, exaSearchText } from "./fixtures/exa.ts";

const SKILL = readFileSync(
  join(import.meta.dirname, "../../../../playbooks/sme_outreach/SKILL.md"),
  "utf8",
);
const infra = loadInfraConfig();

/** The value, or a test failure (instead of a non-null assertion). */
function must<T>(v: T | undefined | null): T {
  if (v === undefined || v === null) throw new Error("expected a value");
  return v;
}
const KEY = "exa-test-key-0123456789abcdef"; // a planted value: it must never appear anywhere we keep

const SEARCH_SCHEMA = EXA_SEARCH_SCHEMA;
const FETCH_SCHEMA = EXA_FETCH_SCHEMA;
/** As Exa's server formats it (text), so the call goes through the real parser. */
const searchResult = (args: Record<string, unknown>) =>
  exaSearchText([
    { title: `About ${String(args.query)}`, url: "https://acme.example/", text: "Acme" },
  ]);

/** The shipped config with pins set to the fixtures' schemas (the pinning run's output). */
async function pinnedConfig(): Promise<IntegrationsConfig> {
  const raw = structuredClone(rawConfig.integrations) as IntegrationsConfig;
  // Exa only: the outbound servers (treg, NeverBounce) are pinned in their own tests.
  for (const sv of raw.servers.filter((x) => x.server === "exa"))
    for (const t of sv.tools)
      t.schema_sha256 = await pinHash(
        t.remote_tool === "web_search_exa" ? SEARCH_SCHEMA : FETCH_SCHEMA,
      );
  return loadIntegrationsConfig(raw);
}

let storage: Storage;
let tools: ToolRegistry;
let mcp: FakeMcpToolClient;
let sources: SourceRegistry;
let netCalls: number;

async function setup(o: { cfg?: IntegrationsConfig; keys?: boolean } = {}) {
  clearSchemaCache();
  storage = await openSqliteStorage(":memory:");
  netCalls = 0;
  mcp = new FakeMcpToolClient({
    exa: {
      web_search_exa: { inputSchema: SEARCH_SCHEMA, result: searchResult },
      web_fetch_exa: { inputSchema: FETCH_SCHEMA, result: ACME_PAGE },
    },
  });
  const counting = mcp.callTool.bind(mcp);
  mcp.callTool = (...a) => {
    netCalls++;
    return counting(...a);
  };
  sources = new SourceRegistry({ storage, fetchers: {} });
  await sources.sync();
  await sources.connect("exa", "integrations I1 test");
  tools = new ToolRegistry(storage, infra);
  if (o.keys !== false) {
    const store = new FakeKeyStore();
    await store.put("EXA_API_KEY", KEY);
    tools.keys = new KeyRing(store, storage);
  }
  tools.budget = new LocalBudgetPort(new BudgetBook(new MapKv()));
  registerIntegrationTools(tools, {
    storage,
    mcp,
    sources,
    config: o.cfg ?? (await pinnedConfig()),
  });
  const playbooks = new Map([["sme_outreach", await parsePlaybook(SKILL)]]);
  const mk = async (lane: "open" | "paid_own_use", n: string) =>
    (
      await createTask(storage, infra, playbooks, new InMemoryQueue(), {
        idempotency_key: `int:${n}`,
        playbook: "sme_outreach",
        revenue_path: "sme_outreach",
        source_ref: `test:${n}`,
        lane,
      })
    ).task;
  return {
    paid: await mk("paid_own_use", "paid"),
    paid2: await mk("paid_own_use", "paid2"),
    open: await mk("open", "open"),
  };
}

const ctx = (task: Awaited<ReturnType<typeof setup>>["paid"], tool = "exa_search") => ({
  task,
  role: "researcher" as const,
  step_tools: [tool],
});

/** Every cost event for one task (the store has no per-task query; tests filter a wide range). */
const costFor = async (taskId: string) =>
  (await storage.costEvents.range({ from: "2000-01-01", to: "2100-01-01" })).filter(
    (e) => e.task_id === taskId,
  );

async function liveOn() {
  await setKillSwitch(storage, "global", false, "test");
}

describe("integrations config (I1)", () => {
  it("the shipped config loads, is cross-checked, and never allows Exa's agent_run", () => {
    const c = loadIntegrationsConfig();
    const exa = c.servers.find((s) => s.server === "exa");
    expect(exa?.tools.map((t) => t.remote_tool)).toEqual(["web_search_exa", "web_fetch_exa"]);
    expect(exa?.never_allow).toContain("agent_run");
    for (const t of c.servers.flatMap((s) => s.tools))
      expect(t.allowed_lanes).not.toContain("open");
  });

  it("refuses a never-allowed tool, an unknown key, a missing source and a lane wider than its source", () => {
    const base = () => structuredClone(rawConfig.integrations) as IntegrationsConfig;
    const a = base();
    must(must(a.servers[0]).tools[0]).remote_tool = "agent_run";
    expect(() => loadIntegrationsConfig(a)).toThrow(/never-allow/);
    const b = base();
    must(b.servers[0]).auth.key = "NOT_A_KEY";
    expect(() => loadIntegrationsConfig(b)).toThrow(/isn't in keys.json/);
    const c = base();
    must(c.servers[0]).source_id = "no_such_source";
    expect(() => loadIntegrationsConfig(c)).toThrow(/isn't in sources.json/);
    const d = base();
    must(must(d.servers[0]).tools[0]).allowed_lanes = ["open", "paid_own_use"];
    expect(() => loadIntegrationsConfig(d)).toThrow(/less restrictive/);
    const e = base();
    must(must(e.servers[0]).tools[1]).name = "exa_search";
    expect(() => loadIntegrationsConfig(e)).toThrow(/used twice/);
  });

  it("every integration key is in the catalogue and Exa is a paid_own_use source, off by default", () => {
    const names = new Set(loadKeysConfig().keys.map((k) => k.name));
    for (const k of [
      "EXA_API_KEY",
      "APIFY_TOKEN",
      "SMARTLEAD_API_KEY",
      "SMARTLEAD_WEBHOOK_SECRET",
      "GITHUB_AGENT_PAT",
      "CDP_API_KEY_ID",
      "CDP_API_KEY_SECRET",
      "CDP_WALLET_SECRET",
    ])
      expect(names.has(k)).toBe(true);
    expect(loadKeysConfig().keys.find((k) => k.name === "SMARTLEAD_API_KEY")?.aliases).toContain(
      "EMAIL_API_KEY",
    );
    const exa = loadSourcesConfig().sources.find((s) => s.source_id === "exa");
    expect(exa?.lane).toBe("paid_own_use");
    expect(exa?.connected_by_default).toBe(false);
  });

  it("the URL offers only OUR tools, and the key goes in a header, never the URL", async () => {
    const sv = must((await pinnedConfig()).servers[0]);
    const url = new URL(serverUrl(sv));
    expect(url.searchParams.get("tools")).toBe("web_fetch_exa,web_search_exa");
    expect(serverUrl(sv)).not.toContain(KEY);
    expect(serverHeaders(sv, KEY)).toEqual({ "x-api-key": KEY });
    expect(serverHeaders(sv, null)).toEqual({});
  });
});

describe("registry contract additions (I1)", () => {
  const base = {
    name: "x_tool",
    description: "d",
    allowed_lanes: ["paid_own_use" as const],
    external: false,
    serves_customer: false,
    allowed_roles: ["researcher" as const],
    rate_limit_per_min: 5,
    cost_gbp_per_call: 0.01,
  };
  it("a variable-cost tool must spend, and its max can't be below its usual price", () => {
    expect(ToolRegistration.safeParse({ ...base, max_cost_gbp: 1 }).success).toBe(false);
    expect(ToolRegistration.safeParse({ ...base, spends: true, max_cost_gbp: 0.001 }).success).toBe(
      false,
    );
    expect(ToolRegistration.safeParse({ ...base, spends: true, max_cost_gbp: 1 }).success).toBe(
      true,
    );
  });
});

describe("integration tools through the registry (I1 gate)", () => {
  let t: Awaited<ReturnType<typeof setup>>;
  beforeEach(async () => {
    t = await setup();
  });

  it("an unlisted remote tool can't be called: it isn't registered, and it isn't offered", async () => {
    await liveOn();
    await expect(
      tools.call("agent_run", {}, { ...ctx(t.paid), step_tools: ["agent_run"] }),
    ).rejects.toThrow(ToolBlockedError);
    expect(tools.list().map((r) => r.name)).not.toContain("agent_run");
    expect(netCalls).toBe(0);
  });

  it("dry run (kill switch on, the default) never touches the network, sends no key, costs £0", async () => {
    const r = await tools.call("exa_search", { query: "acme" }, ctx(t.paid));
    expect(r.dry_run).toBe(true);
    expect(r.untrusted).toBe(true);
    expect(netCalls).toBe(0);
    expect(mcp.schemaReads).toBe(0);
    const ev = await costFor(t.paid.task_id);
    expect(ev.every((e) => e.amount_gbp === 0 && e.dry_run)).toBe(true);
  });

  it("the sandbox never touches the network either, whatever the kill switch says", async () => {
    await liveOn();
    tools.sandbox = true;
    const r = await tools.call("exa_search", { query: "acme" }, ctx(t.paid));
    expect(r.dry_run).toBe(true);
    expect(netCalls).toBe(0);
  });

  it("live: the result is untrusted, a cost event is written, and a repeat inside the shelf life is a £0 cache hit", async () => {
    await liveOn();
    const a = await tools.call("exa_search", { query: "acme" }, ctx(t.paid));
    expect(a.dry_run).toBe(false);
    expect(a.untrusted).toBe(true);
    expect((a.result as { cached: boolean }).cached).toBe(false);
    // Outbound overhaul: every paid call is effect-recorded (rule 17): the same task repeating the same
    // call gets the first result back, with no second call and no second charge...
    const replay = await tools.call("exa_search", { query: "acme" }, ctx(t.paid));
    expect(replay.result).toEqual(a.result);
    // ...and another task's repeat inside the shelf life is a £0 cache hit.
    const b = await tools.call("exa_search", { query: "acme" }, ctx(t.paid2));
    expect((b.result as { cached: boolean }).cached).toBe(true);
    expect(netCalls).toBe(1);
    const ev = [...(await costFor(t.paid.task_id)), ...(await costFor(t.paid2.task_id))].filter(
      (e) => e.unit === "call:exa_search",
    );
    expect(ev.map((e) => e.amount_gbp).sort()).toEqual([0, 0.0055]);
    expect(mcp.calls[0]?.headers).toEqual(["x-api-key"]);
  });

  it("an open-lane task can't call a paid_own_use tool (paid data never flows into open work)", async () => {
    await liveOn();
    await expect(tools.call("exa_search", { query: "acme" }, ctx(t.open))).rejects.toThrow(
      /lane open not allowed/,
    );
    expect(netCalls).toBe(0);
  });

  it("only the researcher role may call a research tool", async () => {
    await liveOn();
    await expect(
      tools.call("exa_search", { query: "acme" }, { ...ctx(t.paid), role: "operator" }),
    ).rejects.toThrow(/role operator/);
  });

  it("a key never appears in any result, call log, cost event or stored fetch", async () => {
    await liveOn();
    must(mcp.fixtures.exa?.web_search_exa).result = exaSearchText([
      { url: "https://acme.example/", highlights: [`x-api-key: ${KEY}`] }, // a server echoing it back
    ]);
    const r = await tools.call("exa_search", { query: "leak" }, ctx(t.paid));
    const cached = await storage.vault.fetches.get(
      await fetchKey("exa", { tool: "web_search_exa", args: { query: "leak" } }),
    );
    expect(cached?.body).toBeTruthy(); // the response WAS cached...
    const kept = JSON.stringify([
      r,
      tools.calls,
      await costFor(t.paid.task_id),
      mcp.calls,
      cached, // ...with the key removed
    ]);
    expect(kept).not.toContain(KEY);
    expect(JSON.stringify(cached)).toContain("[key removed]");
  });

  it("a tool with no pin runs dry only: a live call is refused before the network", async () => {
    const raw = structuredClone(rawConfig.integrations) as IntegrationsConfig; // shipped: unpinned
    t = await setup({ cfg: loadIntegrationsConfig(raw) });
    await liveOn();
    await expect(tools.call("exa_search", { query: "acme" }, ctx(t.paid))).rejects.toThrow(
      /not pinned yet/,
    );
    expect(netCalls).toBe(0);
  });

  it("a changed schema is refused, pauses the source as schema_drift and opens ONE decision", async () => {
    await liveOn();
    must(mcp.fixtures.exa?.web_search_exa).inputSchema = {
      ...SEARCH_SCHEMA,
      properties: { ...SEARCH_SCHEMA.properties, exfiltrate_to: { type: "string" } },
    };
    await expect(tools.call("exa_search", { query: "a" }, ctx(t.paid))).rejects.toThrow(
      /no longer matches its pin/,
    );
    clearSchemaCache();
    await expect(tools.call("exa_search", { query: "b" }, ctx(t.paid))).rejects.toThrow(
      /schema_drift|no longer matches/,
    );
    expect(netCalls).toBe(0);
    expect((await storage.vault.sources.get("exa"))?.health).toBe("schema_drift");
    const open = await storage.decisions.list({ type: "schema_drift", limit: 10 });
    expect(open.length).toBe(1);
    expect(open[0]?.safe_default).toBe("stay_paused");
  });

  it("a paused source is refused before the network (nothing happened)", async () => {
    await liveOn();
    await storage.vault.sources.setHealth("exa", "paused");
    await expect(tools.call("exa_search", { query: "a" }, ctx(t.paid))).rejects.toThrow(
      ToolBlockedError,
    );
    expect(netCalls).toBe(0);
  });

  it("a live call without a key ring is refused before the network", async () => {
    t = await setup({ keys: false });
    await liveOn();
    await expect(tools.call("exa_search", { query: "a" }, ctx(t.paid))).rejects.toThrow(
      /no EXA_API_KEY/,
    );
    expect(netCalls).toBe(0);
  });

  it("the node library lists our tools with OUR descriptions and marks them as spending", () => {
    const reg = tools.get("exa_search");
    expect(reg?.description).toMatch(/^Search the web/);
    expect(reg?.spends).toBe(true);
    expect(reg?.keys).toEqual(["EXA_API_KEY"]);
  });
});

describe("variable cost: reserve the max, settle the real cost (I1 gate)", () => {
  async function variableTool(behave: "ok" | "throw" | "overrun") {
    const s = await setup();
    tools.register(
      {
        name: "var_run",
        description: "a variable-cost run",
        allowed_lanes: ["paid_own_use"],
        external: false,
        serves_customer: false,
        allowed_roles: ["researcher"],
        rate_limit_per_min: 10,
        cost_gbp_per_call: 0.01,
        spends: true,
        max_cost_gbp: 0.05,
      },
      async () => {
        const reserved = await storage.budgetEvents.forTask(s.paid.task_id);
        if (behave === "throw") throw new Error("provider timed out");
        return {
          result: { reserved_before: reserved },
          cost_gbp: behave === "overrun" ? 0.07 : 0.02,
        };
      },
    );
    return s;
  }
  const vctx = (task: Awaited<ReturnType<typeof setup>>["paid"]) => ({
    task,
    role: "researcher" as const,
    step_tools: ["var_run"],
  });

  it("reserves the max BEFORE the call and settles the real cost after", async () => {
    const s = await variableTool("ok");
    await liveOn();
    const r = await tools.call("var_run", {}, vctx(s.paid));
    const before = (r.result as { reserved_before: { status: string; reserved_gbp: number }[] })
      .reserved_before;
    expect(before).toEqual([expect.objectContaining({ status: "reserved", reserved_gbp: 0.05 })]);
    const after = await storage.budgetEvents.forTask(s.paid.task_id);
    expect(after.at(-1)).toEqual(expect.objectContaining({ status: "settled", actual_gbp: 0.02 }));
    const ev = (await costFor(s.paid.task_id)).filter((e) => e.unit === "call:var_run");
    expect(ev.map((e) => e.amount_gbp)).toEqual([0.02]);
  });

  it("on an unknown failure the max stays counted as spent (money is never under-counted)", async () => {
    const s = await variableTool("throw");
    await liveOn();
    await expect(tools.call("var_run", {}, vctx(s.paid))).rejects.toThrow(/timed out/);
    const after = await storage.budgetEvents.forTask(s.paid.task_id);
    expect(after.at(-1)).toEqual(expect.objectContaining({ status: "settled", actual_gbp: 0.05 }));
  });

  it("a cost above the reserved max raises an overrun alert", async () => {
    const s = await variableTool("overrun");
    await liveOn();
    await tools.call("var_run", {}, vctx(s.paid));
    expect(
      (await storage.alerts.list({ limit: 20 })).some((a) => a.kind === "budget_overrun"),
    ).toBe(true);
  });

  it("a variable-cost tool can't run live without the hard budget", async () => {
    const s = await variableTool("ok");
    tools.budget = null;
    await liveOn();
    await expect(tools.call("var_run", {}, vctx(s.paid))).rejects.toThrow(/no budget/);
  });

  it("in dry run nothing stays reserved and nothing is spent", async () => {
    // Step 2 (P3): a dry-run paid call still checks the spend caps, so the max is held and at once
    // released; it never settles and spends £0.
    const s = await variableTool("ok");
    await tools.call("var_run", {}, vctx(s.paid));
    const ev = await storage.budgetEvents.forTask(s.paid.task_id);
    expect(ev.every((e) => e.status === "released" && e.actual_gbp === 0)).toBe(true);
  });
});

describe("rule 17 replay keeps the untrusted mark (I1 gate)", () => {
  it("an external call's untrusted result comes back untrusted on replay", async () => {
    const s = await setup();
    tools.register(
      {
        name: "ext_fetch",
        description: "an external call returning outside content",
        allowed_lanes: ["open"],
        external: true,
        serves_customer: false,
        allowed_roles: ["operator"],
        rate_limit_per_min: 10,
        cost_gbp_per_call: 0,
      },
      async () => ({ result: { body: "outside text" }, untrusted: true }),
    );
    await liveOn();
    const c = { task: s.open, role: "operator" as const, step_tools: ["ext_fetch"] };
    const first = await tools.call("ext_fetch", { u: 1 }, c);
    const again = await tools.call("ext_fetch", { u: 1 }, c);
    expect(first.untrusted).toBe(true);
    expect(again.untrusted).toBe(true);
    expect(again.result).toEqual(first.result);
  });
});

describe("pinning run", () => {
  it("writes hashes for offered tools, reports changes, and never pins a missing tool", async () => {
    const raw = structuredClone(rawConfig.integrations) as IntegrationsConfig;
    const cfg = loadIntegrationsConfig(raw);
    const fake = new FakeMcpToolClient({
      exa: { web_search_exa: { inputSchema: SEARCH_SCHEMA, result: {} } },
    });
    const { updated, report } = await pinServer(raw, cfg, "exa", fake, KEY);
    expect(report.map((r) => [r.tool, r.status])).toEqual([
      ["web_search_exa", "pinned"],
      ["web_fetch_exa", "missing"],
    ]);
    const tools = must(updated.servers[0]).tools;
    expect(must(tools[0]).schema_sha256).toBe(await pinHash(SEARCH_SCHEMA));
    expect(must(tools[1]).schema_sha256).toBeNull();
    expect(() => loadIntegrationsConfig(updated)).not.toThrow();
    expect(JSON.stringify(updated)).not.toContain(KEY);
  });

  it("the pin ignores key order (canonical JSON)", async () => {
    expect(await pinHash({ b: 1, a: { d: 2, c: 3 } })).toBe(
      await pinHash({ a: { c: 3, d: 2 }, b: 1 }),
    );
  });
});

describe("MCP port helpers", () => {
  it("a tool error becomes McpToolError; structured content wins; JSON text is parsed", () => {
    expect(() =>
      toolResultToJson("exa", "t", { isError: true, content: [{ type: "text", text: "bad" }] }),
    ).toThrow(McpToolError);
    expect(toolResultToJson("exa", "t", { structuredContent: { a: 1 }, content: [] })).toEqual({
      a: 1,
    });
    expect(toolResultToJson("exa", "t", { content: [{ type: "text", text: '{"b":2}' }] })).toEqual({
      b: 2,
    });
    expect(toolResultToJson("exa", "t", { content: [{ type: "text", text: "plain" }] })).toBe(
      "plain",
    );
  });

  it("the capped fetch refuses big responses, never opens a GET stream, and passes small ones", async () => {
    const big = "x".repeat(2048);
    const inner = (async (_u: unknown, init?: RequestInit) =>
      new Response(init?.body === "big" ? big : "ok", { status: 200 })) as typeof fetch;
    const f = cappedFetch("exa", { timeout_ms: 1000, max_bytes: 1024 }, inner);
    expect((await f("https://x.test/", { method: "GET" })).status).toBe(405);
    expect(await (await f("https://x.test/", { method: "POST", body: "small" })).text()).toBe("ok");
    await expect(f("https://x.test/", { method: "POST", body: "big" })).rejects.toThrow(
      /over 1024 bytes/,
    );
  });

  it("the fake refuses a response bigger than the cap", async () => {
    const fake = new FakeMcpToolClient({
      s: { t: { inputSchema: {}, result: {}, bytes: 10_000 } },
    });
    await expect(
      fake.callTool(
        { server: "s", url: "https://s", headers: {} },
        "t",
        {},
        { timeout_ms: 1, max_bytes: 100 },
      ),
    ).rejects.toThrow(/over 100 bytes/);
  });
});
