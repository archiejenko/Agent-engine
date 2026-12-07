import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
  type IntegrationsConfig,
  loadInfraConfig,
  loadIntegrationsConfig,
  loadModelsConfig,
  rawConfig,
} from "@ae/config";
import {
  FakeKeyStore,
  FakeMcpToolClient,
  FakeRestToolClient,
  InMemoryQueue,
  NeverBounceClient,
  pollJob,
  type RestCall,
  RestToolError,
  RoutingRestClient,
  TregClient,
} from "@ae/ports";
import { PLACEMENT, type Storage } from "@ae/storage";
import { openSqliteStorage } from "@ae/storage/sqlite";
import { SourceRegistry } from "@ae/verification";
import { beforeEach, describe, expect, it } from "vitest";
import { BudgetBook, LocalBudgetPort, MapKv } from "../budget.ts";
import { setKillSwitch } from "../controls.ts";
import {
  parseNeverBounceCheck,
  parseTregPeopleEmail,
  parseTregScrapeJob,
  parseTregScrapePlan,
  parseTregSignedUrl,
} from "../integration-parsers.ts";
import {
  clearSchemaCache,
  maxChargeUsd,
  pinHash,
  registerIntegrationTools,
} from "../integrations.ts";
import { KeyFailedError, KeyRing } from "../keys.ts";
import { parsePlaybook } from "../playbook.ts";
import { createTask } from "../tasks.ts";
import { allocateForTest } from "../testing-allocations.ts";
import { ToolBlockedError, ToolRegistry } from "../tools.ts";

/**
 * Outbound overhaul Phase 1 (PLAN-outbound.md §11 Phase 1): the treg and NeverBounce tools through the
 * one tool registry, on recorded fixtures (packages/ports/fixtures/). No network anywhere.
 */

const FIX = join(import.meta.dirname, "../../../ports/fixtures");
const fx = <T = { status: number; headers?: Record<string, string>; body: unknown }>(p: string) =>
  JSON.parse(readFileSync(join(FIX, p), "utf8")) as T;
const catalog = (id: string) => fx<{ input: unknown }>(`treg/catalog-${id}.json`).input;

const SKILL = readFileSync(
  join(import.meta.dirname, "../../../../playbooks/sme_outreach/SKILL.md"),
  "utf8",
);
const infra = loadInfraConfig();
const USD_TO_GBP = loadModelsConfig().usd_to_gbp;
/** Planted values: they must never appear anywhere we keep. */
const TREG_KEY = "treg-planted-token-0123456789abcdef";
const NB_KEY = "PLANTED_KEY_VALUE_123";

const must = <T>(v: T | undefined | null): T => {
  if (v === undefined || v === null) throw new Error("missing");
  return v;
};

/** The shipped config with the treg tools pinned to the catalog fixtures (the pinning run's output). */
async function pinnedConfig(): Promise<IntegrationsConfig> {
  const raw = structuredClone(rawConfig.integrations) as IntegrationsConfig;
  for (const sv of raw.servers.filter((x) => x.server.startsWith("treg_")))
    for (const t of sv.tools) t.schema_sha256 = await pinHash(catalog(t.remote_tool));
  return loadIntegrationsConfig(raw);
}

const STATUS_FIX = {
  completed: "treg/job-status-completed.json",
  running: "treg/job-status-running.json",
};

function fakeRest(o: { status?: keyof typeof STATUS_FIX; peopleMiss?: boolean } = {}) {
  return new FakeRestToolClient({
    treg_maps: {
      "mapsdata.web.scrape.job.validate": {
        inputSchema: catalog("mapsdata.web.scrape.job.validate"),
        result: fx("treg/job-validate.json").body,
      },
      "mapsdata.web.scrape.job.start": {
        inputSchema: catalog("mapsdata.web.scrape.job.start"),
        result: fx("treg/job-start.json").body,
        cost_usd: 1.71,
      },
      "mapsdata.web.scrape.job.status": {
        inputSchema: catalog("mapsdata.web.scrape.job.status"),
        result: fx(STATUS_FIX[o.status ?? "completed"]).body,
      },
      "mapsdata.web.scrape.job.results": {
        inputSchema: catalog("mapsdata.web.scrape.job.results"),
        result: fx("treg/job-results.json").body,
      },
    },
    treg_people: {
      "treg.people.email.find": {
        inputSchema: catalog("treg.people.email.find"),
        result: fx(o.peopleMiss ? "treg/people-miss.json" : "treg/people-hit.json").body,
        cost_usd: o.peopleMiss ? 0 : 0.00095,
      },
    },
    neverbounce: {
      "single/check": { inputSchema: null, result: fx("neverbounce/single-check-valid.json").body },
    },
  });
}

let storage: Storage;
let tools: ToolRegistry;
let rest: FakeRestToolClient;
let net: number;
let task: Awaited<ReturnType<typeof createTask>>["task"];
let budget: BudgetBook;

async function setup(
  o: {
    rest?: FakeRestToolClient | RoutingRestClient;
    cfg?: IntegrationsConfig;
    live?: boolean;
  } = {},
) {
  clearSchemaCache();
  storage = await openSqliteStorage(":memory:");
  net = 0;
  rest = o.rest instanceof FakeRestToolClient ? o.rest : fakeRest();
  const client = o.rest ?? rest;
  const inner = client.call.bind(client);
  client.call = (...a) => {
    net++;
    return inner(...a);
  };
  const sources = new SourceRegistry({ storage, fetchers: {} });
  await sources.sync();
  for (const s of ["treg_local_business", "treg_people", "neverbounce"])
    await sources.connect(s, "outbound phase 1 test");
  tools = new ToolRegistry(storage, infra);
  const store = new FakeKeyStore();
  await store.put("TREG_API_TOKEN", TREG_KEY);
  await store.put("NEVERBOUNCE_API_KEY", NB_KEY);
  tools.keys = new KeyRing(store, storage);
  budget = new BudgetBook(new MapKv());
  tools.budget = new LocalBudgetPort(budget);
  registerIntegrationTools(tools, {
    storage,
    mcp: new FakeMcpToolClient(),
    rest: client,
    sources,
    config: o.cfg ?? (await pinnedConfig()),
  });
  const playbooks = new Map([["sme_outreach", await parsePlaybook(SKILL)]]);
  task = (
    await createTask(storage, infra, playbooks, new InMemoryQueue(), {
      idempotency_key: `ob1:${Math.random()}`,
      playbook: "sme_outreach",
      revenue_path: "sme_outreach",
      source_ref: "test:ob1",
      lane: "paid_own_use",
    })
  ).task;
  // A mapping-sized task budget (Phase 2 gives map_cell its own): above the £1.50 scrape cap.
  await (
    storage as unknown as { driver: { run: (s: string, p: unknown[]) => Promise<unknown> } }
  ).driver.run("UPDATE tasks SET budget_gbp = 5 WHERE task_id = ?", [task.task_id]);
  task = { ...task, budget_gbp: 5 };
  if (o.live !== false) await setKillSwitch(storage, "global", false, "test");
  // Per-business tools need an approved campaign allocation (outbound Phase 3, PLAN-outbound.md §7).
  await allocateForTest(storage, infra, [GATED_BUSINESS], { state: "approved" });
}

const GATED_BUSINESS = "12345678";
const call = (tool: string, args: Record<string, unknown>) =>
  tools.call(tool, args, {
    task,
    role: "researcher",
    step_tools: [tool],
    allocation: { business_id: GATED_BUSINESS },
  });

const costFor = async (tool: string) =>
  (await storage.costEvents.range({ from: "2000-01-01", to: "2100-01-01" })).filter(
    (e) => e.unit === `call:${tool}`,
  );

/** Every row of every table, as text (the planted-key scan). */
async function everything(): Promise<string> {
  const out: string[] = [];
  const db = (storage as unknown as { driver: { all: (s: string) => Promise<unknown[]> } }).driver;
  for (const [t, store] of Object.entries(PLACEMENT)) {
    if (store === "local") continue;
    out.push(JSON.stringify(await db.all(`SELECT * FROM ${t}`).catch(() => [])));
  }
  return out.join("\n");
}

const SCRAPE = {
  query: "Plumber",
  country: "uk",
  cities: [{ city: "Bolton", state: "England" }],
  total_limit: 300,
};
const PEOPLE = { domain: "example-plumbing.co.uk", full_name: "Jane Doe" };

describe("integrations config: every paid tool declares its maximum (outbound phase 1)", () => {
  const base = () => structuredClone(rawConfig.integrations) as IntegrationsConfig;
  const tool = (c: IntegrationsConfig, name: string) =>
    must(c.servers.flatMap((s) => s.tools).find((t) => t.name === name));

  it("passes: the shipped config loads; every spending tool has max_cost_gbp and a provider cap", () => {
    const c = loadIntegrationsConfig();
    const paid = c.servers.flatMap((s) => s.tools).filter((t) => t.spends);
    expect(paid.map((t) => t.name).sort()).toEqual([
      "exa_fetch",
      "exa_search",
      "maps_scrape_start",
      "people_email_find",
      "people_search", // bias #50 fix (2026-12-07): US name lookup on the business's own domain
      "verify_email",
    ]);
    for (const t of paid) {
      expect(t.max_cost_gbp, t.name).toBeGreaterThan(0);
      expect(t.provider_cap ?? (t.max_charge_arg ? "arg" : undefined), t.name).toBeDefined();
    }
  });

  it("fails: a paid tool without max_cost_gbp is refused", () => {
    const c = base();
    delete (tool(c, "verify_email") as { max_cost_gbp?: number }).max_cost_gbp;
    expect(() => loadIntegrationsConfig(c)).toThrow(/needs max_cost_gbp/);
  });

  it("fails: a header cap on a server with no cap header, a REST tool with no http, a fixed price above its max", () => {
    const a = base();
    delete (must(a.servers.find((s) => s.server === "treg_maps")) as { cap_header?: string })
      .cap_header;
    expect(() => loadIntegrationsConfig(a)).toThrow(/needs the server's cap_header/);
    const b = base();
    delete (tool(b, "maps_scrape_status") as { http?: unknown }).http;
    expect(() => loadIntegrationsConfig(b)).toThrow(/REST tool needs http/);
    const c = base();
    tool(c, "verify_email").cost_gbp_per_call = 0.01;
    expect(() => loadIntegrationsConfig(c)).toThrow(/fixed-price tool/);
  });

  it("fails: a server that can't be pinned must say why; an MCP server can't take its key in the URL", () => {
    const a = base();
    delete (must(a.servers.find((s) => s.server === "neverbounce")) as { _schema_note?: string })
      ._schema_note;
    expect(() => loadIntegrationsConfig(a)).toThrow(/schema_source none needs a _schema_note/);
    const b = base();
    must(b.servers.find((s) => s.server === "exa")).auth = {
      query_param: "key",
      key: "EXA_API_KEY",
    };
    expect(() => loadIntegrationsConfig(b)).toThrow(/takes its key in a header/);
  });

  it("fails: a caller-visible header that our code sets (the cap) can't be fixed by config", () => {
    const a = base();
    tool(a, "people_email_find").fixed_headers = { "X-Treg-Route-Max-Cost": "9.99" };
    expect(() => loadIntegrationsConfig(a)).toThrow(/set by our code/);
  });
});

describe("treg tools through the registry (outbound phase 1)", () => {
  beforeEach(() => setup());

  it("dry run (kill switch on): no network, no key, £0", async () => {
    await setup({ live: false });
    const r = await call("maps_scrape_start", SCRAPE);
    expect(r.dry_run).toBe(true);
    expect(net).toBe(0);
    expect((await costFor("maps_scrape_start")).every((e) => e.amount_gbp === 0)).toBe(true);
  });

  it("maps_scrape_start: body = caller args + fixed args; the cap and an idempotency key go in headers", async () => {
    const r = await call("maps_scrape_start", SCRAPE);
    expect(r.untrusted).toBe(true);
    const c = must(rest.calls[0]);
    expect(c.method).toBe("POST");
    expect(c.url).toBe("https://treg.to/call/mapsdata.web.scrape.job.start");
    expect(c.body).toEqual({
      ...SCRAPE,
      limit_basis: "rows",
      max_emails_per_company: 1,
      include_variants: false,
    });
    expect(c.headers).toEqual(["Idempotency-Key", "X-Treg-Route-Max-Cost", "X-Treg-Token"]);
    expect(c.header_values["X-Treg-Route-Max-Cost"]).toBe(maxChargeUsd(1.5, USD_TO_GBP).toFixed(2));
    expect(c.header_values["Idempotency-Key"]).toMatch(/^[0-9a-f]{40}$/);
    // The job's signed download links are dropped by the parser; the counts are kept.
    expect((r.result as { body: unknown }).body).toEqual({
      job_id: "8f2c0000-0000-4000-8000-000000000001",
      status: "queued",
      progress: 0,
      lead_count: null,
      email_count: null,
      warnings: [],
    });
    // The cost is what treg reported (the hold), in GBP, within the cap.
    const ev = await costFor("maps_scrape_start");
    expect(ev.map((e) => e.amount_gbp)).toEqual([Math.round(1.71 * USD_TO_GBP * 1e6) / 1e6]);
    expect(must(ev[0]).amount_gbp).toBeLessThanOrEqual(1.5);
  });

  it("refuses before the network: a fixed argument, an unknown country, a bad cities list, too many rows", async () => {
    for (const bad of [
      { ...SCRAPE, include_variants: true },
      { ...SCRAPE, country: "fr" },
      { ...SCRAPE, cities: [{ city: "Bolton" }] },
      { ...SCRAPE, cities: [{ city: "Bolton", state: "England", zip: "BL1" }] },
      { ...SCRAPE, total_limit: 5000 },
    ])
      await expect(call("maps_scrape_start", bad)).rejects.toBeInstanceOf(ToolBlockedError);
    expect(net).toBe(0);
  });

  it("each paid tool is effect-recorded: a crash after the provider acted never calls or charges twice", async () => {
    for (const [tool, server, endpoint, args] of [
      ["maps_scrape_start", "treg_maps", "mapsdata.web.scrape.job.start", SCRAPE],
      ["people_email_find", "treg_people", "treg.people.email.find", PEOPLE],
      ["verify_email", "neverbounce", "single/check", { email: "jane.doe@example-plumbing.co.uk" }],
    ] as const) {
      await setup();
      // The provider acts, then the answer is lost (a dropped connection after the work was done).
      const fixture = must(rest.fixtures[server]?.[endpoint]);
      const inner = rest.call.bind(rest);
      let first = true;
      rest.call = async (c, o) => {
        const r = await inner(c, o);
        if (first) {
          first = false;
          throw new Error("connection reset after the provider answered");
        }
        return r;
      };
      expect(fixture).toBeTruthy();
      await expect(call(tool, args)).rejects.toThrow(/connection reset/);
      const charged = await costFor(tool);
      expect(charged.length, tool).toBe(1); // counted once, at the maximum (never under-count)
      // The retry is refused before the network: the first attempt's outcome is unknown.
      await expect(call(tool, args)).rejects.toThrow(/outcome is unknown/);
      expect(rest.calls.length, tool).toBe(1);
      expect((await costFor(tool)).length, tool).toBe(1);
      // A person confirms it didn't happen; the retry carries the SAME idempotency key, so a provider
      // that did act replays its first answer instead of charging again.
      const [eff] = await storage.effects.forTask(task.task_id);
      await storage.effects.finish(must(eff).key, "not_happened", null, "checked by a person");
      await call(tool, args);
      expect(rest.calls.length, tool).toBe(2);
      if (server !== "neverbounce")
        expect(rest.calls[1]?.header_values["Idempotency-Key"]).toBe(
          rest.calls[0]?.header_values["Idempotency-Key"],
        );
      // A completed call is never repeated: the same call again is the recorded result.
      await call(tool, args);
      expect(rest.calls.length, tool).toBe(2);
    }
  });

  it("over treg's cap (402 route_max_cost) is refused: nothing happened, reservation released, nothing charged", async () => {
    must(rest.fixtures.treg_people?.["treg.people.email.find"]).error = "over_cap";
    await expect(call("people_email_find", PEOPLE)).rejects.toBeInstanceOf(ToolBlockedError);
    expect((await costFor("people_email_find")).filter((e) => e.amount_gbp > 0)).toEqual([]);
    const [eff] = await storage.effects.forTask(task.task_id);
    expect(must(eff).status).toBe("not_happened");
    expect(budget.usage(`task:${task.task_id}`)).toMatchObject({ reserved: 0, spent: 0 });
  });

  it("people_email_find: domain match strict, name + domain only, raw answer dropped, a miss is free", async () => {
    const hit = await call("people_email_find", PEOPLE);
    expect(rest.calls[0]?.header_values["X-Treg-Route-Domain-Match"]).toBe("strict");
    expect(rest.calls[0]?.body).toEqual(PEOPLE);
    const body = (hit.result as { body: unknown }).body;
    expect(body).toEqual({
      email: "jane.doe@example-plumbing.co.uk",
      provider: "tomba",
      domain_match: true,
      // D12: treg's 0..1 confidence and whether the provider checked the mailbox.
      confidence: 0.91,
      verified: true,
    });
    expect(JSON.stringify(await everything())).not.toContain("+44 7700 900000"); // raw's phone
    await expect(
      call("people_email_find", { ...PEOPLE, linkedin_url: "https://linkedin.com/in/x" }),
    ).rejects.toThrow(/isn't allowed/);
    await expect(call("people_email_find", { ...PEOPLE, domain: "gmail.com" })).rejects.toThrow(
      /don't search for/,
    );
    await setup({ rest: fakeRest({ peopleMiss: true }) });
    const miss = await call("people_email_find", PEOPLE);
    expect((miss.result as { body: { email: unknown } }).body.email).toBeNull();
    expect((await costFor("people_email_find")).map((e) => e.amount_gbp)).toEqual([0]);
  });

  it("maps_scrape_status is never served from the cache (polling sees the job move)", async () => {
    await call("maps_scrape_status", { job_id: "8f2c0000-0000-4000-8000-000000000001" });
    await setup({ rest: fakeRest({ status: "running" }) });
    const a = await call("maps_scrape_status", { job_id: "j1" });
    const b = await tools.call(
      "maps_scrape_status",
      { job_id: "j1" },
      {
        task: (
          await createTask(
            storage,
            infra,
            new Map([["sme_outreach", await parsePlaybook(SKILL)]]),
            new InMemoryQueue(),
            {
              idempotency_key: "ob1:other",
              playbook: "sme_outreach",
              revenue_path: "sme_outreach",
              source_ref: "test:ob1b",
              lane: "paid_own_use",
            },
          )
        ).task,
        role: "researcher",
        step_tools: ["maps_scrape_status"],
      },
    );
    expect((a.result as { cached: boolean }).cached).toBe(false);
    expect((b.result as { cached: boolean }).cached).toBe(false);
    expect(net).toBe(2);
    expect(rest.calls[0]?.query).toEqual({ job_id: "j1" });
    expect(rest.calls[0]?.method).toBe("GET");
  });

  it("an unpinned treg tool runs dry only; a changed catalog schema is refused and pauses the source", async () => {
    await setup({ cfg: loadIntegrationsConfig() });
    await expect(call("maps_scrape_validate", SCRAPE)).rejects.toThrow(/not pinned yet/);
    expect(net).toBe(0);
    await setup();
    must(rest.fixtures.treg_maps?.["mapsdata.web.scrape.job.validate"]).inputSchema = {
      changed: true,
    };
    await expect(call("maps_scrape_validate", SCRAPE)).rejects.toThrow(/changed/);
    expect(net).toBe(0);
    expect((await storage.vault.sources.get("treg_local_business"))?.health).toBe("schema_drift");
  });

  it("node cost on fakes is within 1.5x of the plan's estimate (PLAN-outbound.md §10)", async () => {
    await call("verify_email", { email: "a@example-plumbing.co.uk" });
    await call("people_email_find", PEOPLE);
    await call("maps_scrape_start", SCRAPE);
    const cost = async (t: string) => (await costFor(t)).reduce((s, e) => s + e.amount_gbp, 0);
    expect(await cost("verify_email")).toBeLessThanOrEqual(1.5 * 0.0063);
    expect(await cost("people_email_find")).toBeLessThanOrEqual(1.5 * 0.04);
    // map_cell's estimate is £0.10–£0.45 per cell; a 300-row fake job holds 300 x $0.0019.
    expect(await cost("maps_scrape_start")).toBeLessThanOrEqual(1.5 * 1.5);
  });
});

describe("the NeverBounce key goes only in the adapter's URL, and nowhere we keep (planted-key scrub)", () => {
  it("the fake sees the key as a secret query NAME only; the URL and query hold no key", async () => {
    await setup();
    await call("verify_email", { email: "jane.doe@example-plumbing.co.uk" });
    const c = must(rest.calls[0]);
    expect(c.secret_query).toEqual(["key"]);
    expect(c.url).toBe(
      "https://api.neverbounce.com/v4.2/single/check?email=jane.doe%40example-plumbing.co.uk&timeout=10",
    );
    expect(c.headers).toEqual([]);
    expect(await everything()).not.toContain(NB_KEY);
  });

  it("with the real adapter: a refusal that echoes the key and a network error that names the URL never leak it", async () => {
    const seen: string[] = [];
    let mode: "echo" | "throw" | "ok" = "echo";
    const nbFetch = (async (url: string) => {
      seen.push(String(url));
      if (mode === "throw") throw new TypeError(`fetch failed for ${url}`);
      const f =
        mode === "echo" ? "neverbounce/auth-failure.json" : "neverbounce/single-check-valid.json";
      return new Response(JSON.stringify(fx(f).body), { status: 200 });
    }) as unknown as typeof fetch;
    const router = new RoutingRestClient({ neverbounce: new NeverBounceClient(nbFetch) });
    await setup({ rest: router });
    // The real adapter puts the key in the URL (NeverBounce's only option)...
    const err = await call("verify_email", { email: "a@example-plumbing.co.uk" }).catch((e) => e);
    expect(err).toBeInstanceOf(KeyFailedError);
    expect(seen[0]).toContain(`key=${NB_KEY}`);
    // ...but the error, the key registry, every table and the call log never hold it.
    expect(String(err.message)).not.toContain(NB_KEY);
    expect((await storage.keyRegistry.get("NEVERBOUNCE_API_KEY"))?.status).toBe("failing");
    mode = "throw";
    await storage.keyRegistry.put("NEVERBOUNCE_API_KEY", { status: "ok", last_error: null });
    const err2 = await call("verify_email", { email: "b@example-plumbing.co.uk" }).catch((e) => e);
    expect(String(err2.message)).not.toContain(NB_KEY);
    mode = "ok";
    await call("verify_email", { email: "c@example-plumbing.co.uk" });
    expect(await everything()).not.toContain(NB_KEY);
    expect(JSON.stringify(tools.calls)).not.toContain(NB_KEY);
  });
});

describe("treg real adapter (fake fetch)", () => {
  const C: RestCall = {
    server: "treg_people",
    tool: "treg.people.email.find",
    method: "POST",
    url: "https://treg.to/call/treg.people.email.find",
    query: {},
    body: PEOPLE,
    headers: { "X-Treg-Token": TREG_KEY },
  };
  const respond = (status: number, body: unknown, headers: Record<string, string> = {}) =>
    (async () =>
      new Response(JSON.stringify(body), { status, headers })) as unknown as typeof fetch;
  const O = { timeout_ms: 1000, max_bytes: 100_000 };

  it("reads the cost (micro-USD) and the call id from treg's headers", async () => {
    const f = fx("treg/people-hit.json") as { body: unknown; headers: Record<string, string> };
    const r = await new TregClient(respond(200, f.body, f.headers)).call(C, O);
    expect(r.cost_usd).toBeCloseTo(0.00095);
    expect(r.call_id).toBe("call_fixture_people_1");
  });

  it("402 route_max_cost is over_cap (nothing happened); a 401 is a key failure; a 5xx is unknown", async () => {
    const f = fx("treg/route-max-cost-402.json") as {
      body: unknown;
      headers: Record<string, string>;
    };
    const e1 = await new TregClient(respond(402, f.body, f.headers)).call(C, O).catch((e) => e);
    expect(e1).toBeInstanceOf(RestToolError);
    expect(e1.reason).toBe("over_cap");
    expect(e1.nothingHappened).toBe(true);
    const e2 = await new TregClient(
      respond(401, { error: `bad token ${TREG_KEY}` }, { "X-Treg-Error": "1" }),
    )
      .call(C, O)
      .catch((e) => e);
    expect(e2.reason).toBe("auth");
    expect(e2.message).not.toContain(TREG_KEY);
    const e3 = await new TregClient(respond(502, { error: "upstream" })).call(C, O).catch((e) => e);
    expect(e3.reason).toBe("http");
    expect(e3.nothingHappened).toBe(false);
  });

  it("reads an endpoint's input schema from the public catalog, without a key", async () => {
    let sent: RequestInit | undefined;
    let url = "";
    const f = (async (u: string, init: RequestInit) => {
      url = String(u);
      sent = init;
      return new Response(
        JSON.stringify({ endpoint: { input: catalog("treg.people.email.find") } }),
      );
    }) as unknown as typeof fetch;
    const s = await new TregClient(f).toolSchema("treg_people", "treg.people.email.find", O);
    expect(s).toEqual(catalog("treg.people.email.find"));
    expect(url).toBe("https://treg.to/catalog/endpoints/treg.people.email.find");
    expect(JSON.stringify(sent?.headers)).not.toContain("X-Treg-Token");
  });

  it("pollJob polls until the job ends, and hands back a running job when the poll budget runs out", async () => {
    const seq = ["queued", "running", "completed"];
    let i = 0;
    const done = await pollJob(async () => ({ status: seq[Math.min(i++, 2)] as string }), {
      interval_ms: 60_000,
      max_polls: 10,
      sleep: async () => undefined,
    });
    expect(done).toMatchObject({ state: "completed", polls: 3 });
    const stuck = await pollJob(async () => ({ status: "running" }), {
      interval_ms: 1,
      max_polls: 2,
      sleep: async () => undefined,
    });
    expect(stuck.state).toBe("running");
    const cancelled = await pollJob(async () => ({ status: "cancelled" }), {
      interval_ms: 1,
      max_polls: 2,
      sleep: async () => undefined,
    });
    expect(cancelled.state).toBe("cancelled"); // billed for rows already delivered
  });
});

describe("response parsers (strict; personal fields and signed links dropped)", () => {
  it("passes: each recorded fixture parses", () => {
    expect(parseTregScrapeJob(fx("treg/job-status-completed.json").body)).toEqual({
      job_id: "8f2c0000-0000-4000-8000-000000000001",
      status: "completed",
      progress: 100,
      lead_count: 12,
      email_count: 7,
      warnings: [],
    });
    expect(
      JSON.stringify(parseTregScrapeJob(fx("treg/job-status-completed.json").body)),
    ).not.toContain("SECRETSIG");
    expect(parseTregSignedUrl(fx("treg/job-results.json").body).url).toMatch(/^https:/);
    expect(parseNeverBounceCheck(fx("neverbounce/single-check-catchall.json").body)).toEqual({
      result: "catchall",
      flags: ["has_dns", "has_dns_mx"],
    });
    expect(JSON.stringify(parseTregPeopleEmail(fx("treg/people-hit.json").body))).not.toContain(
      'Doe"',
    );
  });

  it("fails: a missing job id, an http link, a non-email, an unknown verification result", () => {
    expect(() => parseTregScrapeJob({ status: "queued" })).toThrow(/no job id/);
    expect(() => parseTregSignedUrl({ url: "http://x.example/a.csv" })).toThrow(/https/);
    expect(() => parseTregPeopleEmail({ output: { email: "not-an-email" } })).toThrow(
      /isn't an email/,
    );
    expect(() => parseNeverBounceCheck({ status: "success", result: "maybe" })).toThrow(
      /unknown result/,
    );
    expect(() => parseNeverBounceCheck(fx("neverbounce/auth-failure.json").body)).toThrow(
      /success/,
    );
  });
});

describe("maps_scrape_validate is parsed like its siblings (outbound phase 2)", () => {
  it("passes: validate then start on the same source; the plan keeps only what we use", async () => {
    await setup();
    const v = (await call("maps_scrape_validate", SCRAPE)).result as { body: unknown };
    expect(v.body).toEqual({
      query_terms: ["Plumber"],
      regions: [{ city: "Bolton", state: "England" }],
      total_limit: 300,
      clamped_to_allowance: false,
    });
    // One fingerprint per source: the start that follows isn't mistaken for format drift.
    await expect(call("maps_scrape_start", SCRAPE)).resolves.toBeDefined();
  });

  it("fails: a plan with no query terms or a region without a city is format drift", () => {
    expect(() => parseTregScrapePlan({ regions: [] })).toThrow(/no query terms/);
    expect(() => parseTregScrapePlan({ query_terms: ["x"], regions: [{ state: "FL" }] })).toThrow(
      /no city/,
    );
  });
});
