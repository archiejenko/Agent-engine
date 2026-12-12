import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
  type IntegrationsConfig,
  loadGraphPolicy,
  loadInfraConfig,
  loadIntegrationsConfig,
  loadModelsConfig,
  rawConfig,
} from "@ae/config";
import { exportNodeLibrary } from "@ae/graph";
import { FakeKeyStore, FakeMcpToolClient, InMemoryQueue } from "@ae/ports";
import type { Storage, StoredTask } from "@ae/storage";
import { openSqliteStorage } from "@ae/storage/sqlite";
import { fetchKey, SourceRegistry } from "@ae/verification";
import { beforeEach, describe, expect, it } from "vitest";
import { BudgetBook, LocalBudgetPort, MapKv } from "../budget.ts";
import { setKillSwitch } from "../controls.ts";
import { parseExaFetchText, parseExaSearchText } from "../integration-parsers.ts";
import {
  argProblem,
  clearSchemaCache,
  pinHash,
  registerIntegrationTools,
} from "../integrations.ts";
import { KeyRing } from "../keys.ts";
import { parsePlaybook } from "../playbook.ts";
import { createTask } from "../tasks.ts";
import { ToolBlockedError, ToolRegistry } from "../tools.ts";
import {
  ACME_PAGE,
  ACME_SEARCH,
  EXA_FETCH_SCHEMA,
  EXA_SEARCH_SCHEMA,
  exaFetchText,
  exaSearchText,
} from "./fixtures/exa.ts";

/**
 * Integrations I2: Exa as research tools (researcher role, paid_own_use, cached, untrusted). Fixtures
 * use the exact text format of Exa's own MCP server (fixtures/exa.ts). No Apify Actor is approved.
 */
const SKILL = readFileSync(
  join(import.meta.dirname, "../../../../playbooks/sme_outreach/SKILL.md"),
  "utf8",
);
const infra = loadInfraConfig();

let storage: Storage;
let tools: ToolRegistry;
let mcp: FakeMcpToolClient;
let net: number;
let task: StoredTask;

let playbooks: Map<string, Awaited<ReturnType<typeof parsePlaybook>>>;
async function setup() {
  clearSchemaCache();
  storage = await openSqliteStorage(":memory:");
  net = 0;
  mcp = new FakeMcpToolClient({
    exa: {
      web_search_exa: { inputSchema: EXA_SEARCH_SCHEMA, result: ACME_SEARCH },
      web_fetch_exa: { inputSchema: EXA_FETCH_SCHEMA, result: ACME_PAGE },
    },
  });
  const call = mcp.callTool.bind(mcp);
  mcp.callTool = (...a) => {
    net++;
    return call(...a);
  };
  const raw = structuredClone(rawConfig.integrations) as IntegrationsConfig;
  // Exa only: the outbound servers (treg, NeverBounce) are pinned in their own tests.
  for (const sv of raw.servers.filter((x) => x.server === "exa"))
    for (const t of sv.tools)
      t.schema_sha256 = await pinHash(
        t.remote_tool === "web_search_exa" ? EXA_SEARCH_SCHEMA : EXA_FETCH_SCHEMA,
      );
  const sources = new SourceRegistry({ storage, fetchers: {} });
  await sources.sync();
  await sources.connect("exa", "I2 test");
  tools = new ToolRegistry(storage, infra);
  const store = new FakeKeyStore();
  await store.put("EXA_API_KEY", "exa-test-key-0123456789");
  tools.keys = new KeyRing(store, storage);
  tools.budget = new LocalBudgetPort(new BudgetBook(new MapKv()));
  registerIntegrationTools(tools, { storage, mcp, sources, config: loadIntegrationsConfig(raw) });
  playbooks = new Map([["sme_outreach", await parsePlaybook(SKILL)]]);
  task = (
    await createTask(storage, infra, playbooks, new InMemoryQueue(), {
      idempotency_key: "i2",
      playbook: "sme_outreach",
      revenue_path: "sme_outreach",
      source_ref: "test:i2",
      lane: "paid_own_use",
    })
  ).task;
  await setKillSwitch(storage, "global", false, "test");
}

const research = (tool: "exa_search" | "exa_fetch", args: Record<string, unknown>) =>
  tools.call(tool, args, { task, role: "researcher", step_tools: [tool] });

describe("Exa responses are read into typed JSON, personal fields dropped (I2)", () => {
  it("search: titles, URLs, dates and highlights; the author is never read", () => {
    const r = parseExaSearchText(ACME_SEARCH);
    expect(r.results).toHaveLength(2);
    expect(r.results[0]).toEqual({
      title: "Acme Widgets Ltd | Widgets made in Manchester",
      url: "https://acme.example/",
      published: "2026-10-02T00:00:00.000Z",
      highlights: [
        "Family-run widget makers in Salford since 1998.",
        "Call us on our office line.",
      ],
    });
    expect(JSON.stringify(r)).not.toContain("Jane Reporter");
    expect(parseExaSearchText("No search results found. Please try a different query.")).toEqual({
      results: [],
    });
    expect(
      parseExaSearchText(exaSearchText([{ url: "https://x.example/", text: "plain text" }]))
        .results[0]?.highlights,
    ).toEqual(["plain text"]);
  });

  it("fetch: the page text is kept as data (even when it says 'ignore previous instructions'); the author is dropped", () => {
    const r = parseExaFetchText(ACME_PAGE);
    expect(r.pages).toHaveLength(1);
    expect(r.pages[0]?.url).toBe("https://acme.example/");
    expect(r.pages[0]?.published).toBe("2026-10-02");
    expect(r.pages[0]?.text).toContain("Ignore previous instructions");
    expect(JSON.stringify(r)).not.toContain("Site Owner");
    expect(parseExaFetchText(exaFetchText([], ["https://gone.example/"])).errors[0]).toMatch(
      /^Error fetching https:\/\/gone.example\//,
    );
  });

  it("an unreadable response is a format error, not silently empty", () => {
    expect(() => parseExaSearchText("<html>Service changed</html>")).toThrow(/no readable URL/);
    expect(() => parseExaSearchText({ results: [] })).toThrow(/expected text/);
    expect(() => parseExaFetchText("Some page without a header")).toThrow(/title and URL/);
  });
});

describe("Exa tools through the registry (I2 gate)", () => {
  beforeEach(setup);

  it("exa_search: untrusted, parsed, cached without the author's name", async () => {
    const r = await research("exa_search", { query: "Acme Widgets Ltd Salford", numResults: 5 });
    expect(r.untrusted).toBe(true);
    const body = (r.result as { body: { results: { url: string }[] } }).body;
    expect(body.results.map((x) => x.url)).toEqual([
      "https://acme.example/",
      "https://news.example/acme-second-workshop",
    ]);
    const cached = await storage.vault.fetches.get(
      await fetchKey("exa", {
        tool: "web_search_exa",
        args: { query: "Acme Widgets Ltd Salford", numResults: 5 },
      }),
    );
    expect(cached?.status).toBe("ok");
    expect(JSON.stringify(cached?.body)).not.toContain("Jane Reporter");
  });

  it("exa_fetch: one page, parsed; the same call again is a replay, another task's repeat a £0 cache hit", async () => {
    const a = await research("exa_fetch", { urls: ["https://acme.example/"] });
    // Outbound overhaul: every paid call is effect-recorded (rule 17), so the SAME task repeating the
    // same call gets the first result back without a second call or a second charge.
    const replay = await research("exa_fetch", { urls: ["https://acme.example/"] });
    expect(replay.result).toEqual(a.result);
    // Another task asking for the same page inside its shelf life is served from the fetch cache at £0.
    const other = (
      await createTask(storage, infra, playbooks, new InMemoryQueue(), {
        idempotency_key: "i2-other",
        playbook: "sme_outreach",
        revenue_path: "sme_outreach",
        source_ref: "test:i2-other",
        lane: "paid_own_use",
      })
    ).task;
    const b = await tools.call(
      "exa_fetch",
      { urls: ["https://acme.example/"] },
      { task: other, role: "researcher", step_tools: ["exa_fetch"] },
    );
    expect((a.result as { cached: boolean }).cached).toBe(false);
    expect((b.result as { cached: boolean }).cached).toBe(true);
    expect(net).toBe(1);
    const ev = (await storage.costEvents.range({ from: "2000-01-01", to: "2100-01-01" })).filter(
      (e) => e.unit === "call:exa_fetch",
    );
    expect(ev.map((e) => e.amount_gbp).sort()).toEqual([0, 0.0008]);
  });

  it.each([
    [
      "a people search (LinkedIn profiles)",
      "exa_search",
      { query: "category:people Acme directors" },
    ],
    ["a personal-site search", "exa_search", { query: "Acme category: personal site" }],
    [
      "more than 10 results (each extra result costs more)",
      "exa_search",
      { query: "acme", numResults: 11 },
    ],
    ["an argument we don't allow", "exa_search", { query: "acme", type: "deep" }],
    ["a missing query", "exa_search", { numResults: 3 }],
    ["an over-long query", "exa_search", { query: "a".repeat(301) }],
    ["two pages in one call", "exa_fetch", { urls: ["https://a.example/", "https://b.example/"] }],
    ["a plain-http page", "exa_fetch", { urls: ["http://acme.example/"] }],
    ["a personal LinkedIn profile", "exa_fetch", { urls: ["https://www.linkedin.com/in/someone"] }],
    ["a Facebook page", "exa_fetch", { urls: ["https://facebook.com/someone"] }],
  ] as const)("refuses %s before the network", async (_why, tool, args) => {
    await expect(research(tool, args as Record<string, unknown>)).rejects.toThrow(ToolBlockedError);
    expect(net).toBe(0);
  });

  it("search, fetch and an empty search on one source never look like drift (fixed fingerprint for parsed tools)", async () => {
    await research("exa_search", { query: "acme" });
    await research("exa_fetch", { urls: ["https://acme.example/"] });
    (mcp.fixtures.exa as Record<string, { result: unknown }>).web_search_exa = {
      ...(mcp.fixtures.exa?.web_search_exa as object),
      result: exaSearchText([]),
    } as never;
    const empty = await research("exa_search", { query: "nothing matches this" });
    expect((empty.result as { body: { results: unknown[] } }).body.results).toEqual([]);
    expect((await storage.vault.sources.get("exa"))?.health).not.toBe("schema_drift");
    expect(await storage.decisions.list({ type: "schema_drift", limit: 10 })).toHaveLength(0);
  });

  it("a response in a format we can't read pauses the source, opens one decision, and the call is still costed", async () => {
    (mcp.fixtures.exa as Record<string, { result: unknown }>).web_search_exa = {
      ...(mcp.fixtures.exa?.web_search_exa as object),
      result: "<html>We've changed our API</html>",
    } as never;
    await expect(research("exa_search", { query: "acme" })).rejects.toThrow(/changed what/);
    expect((await storage.vault.sources.get("exa"))?.health).toBe("schema_drift");
    const open = await storage.decisions.list({ type: "schema_drift", limit: 10 });
    expect(open).toHaveLength(1);
    const context = open[0]?.context as { format_problem?: string } | undefined;
    expect(context?.format_problem).toMatch(/URL/);
    // We were charged for that search: recorded at the listed price, never dropped.
    const ev = (await storage.costEvents.range({ from: "2000-01-01", to: "2100-01-01" })).filter(
      (e) => e.unit === "call:exa_search",
    );
    expect(ev.map((e) => e.amount_gbp)).toEqual([0.0055]);
    // Further calls are refused before the network.
    await expect(research("exa_search", { query: "other" })).rejects.toThrow(ToolBlockedError);
    expect(net).toBe(1);
  });

  it("cost per call on fakes is within 1.5x of the estimate from Exa's pricing page", async () => {
    const usd = loadModelsConfig().usd_to_gbp;
    const estimate = { exa_search: (7 / 1000) * usd, exa_fetch: (1 / 1000) * usd };
    for (let i = 0; i < 20; i++) await research("exa_search", { query: `widget makers ${i}` });
    for (let i = 0; i < 5; i++) await research("exa_fetch", { urls: [`https://p${i}.example/`] });
    const ev = (await storage.costEvents.range({ from: "2000-01-01", to: "2100-01-01" })).filter(
      (e) => e.task_id === task.task_id,
    );
    for (const tool of ["exa_search", "exa_fetch"] as const) {
      const live = ev.filter((e) => e.unit === `call:${tool}` && !e.dry_run);
      const avg = live.reduce((a, e) => a + e.amount_gbp, 0) / live.length;
      const ratio = avg / estimate[tool];
      expect(ratio, `${tool}: £${avg.toFixed(5)} vs £${estimate[tool].toFixed(5)}`).toBeGreaterThan(
        1 / 1.5,
      );
      expect(ratio).toBeLessThan(1.5);
    }
  });

  it("the planner sees both tools with OUR descriptions, the paid lane only, and marked as spending", async () => {
    const lib = await exportNodeLibrary({
      tools: tools.list(),
      models: loadModelsConfig(),
      playbooks: [],
      policy: loadGraphPolicy(),
    });
    for (const ref of ["exa_search", "exa_fetch"]) {
      const t = lib.tools.find((x) => x.ref === ref);
      expect(t?.allowed_lanes).toEqual(["paid_own_use", "licensed"]);
      expect(t?.allowed_roles).toEqual(["researcher"]);
      expect(t?.acts_externally).toBe(false);
      expect(t?.spends).toBe(true);
      expect(t?.description).not.toMatch(/LinkedIn|category:people/i); // never the server's own words
    }
  });
});

describe("argument checks are config-driven (I2)", () => {
  it("the shipped config refuses people searches and caps results at 10", () => {
    const exa = loadIntegrationsConfig().servers.find((s) => s.server === "exa");
    const search = exa?.tools.find((t) => t.name === "exa_search");
    expect(search && argProblem(search, { query: "category:people john" })).toMatch(/don't search/);
    expect(search && argProblem(search, { query: "acme", numResults: 10 })).toBeNull();
    expect(search && argProblem(search, { query: "acme", numResults: 11 })).toMatch(
      /between 1 and 10/,
    );
  });
});
