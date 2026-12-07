import { readFileSync } from "node:fs";
import { join } from "node:path";
import { AgentService, fakeModel, handleJob, loadPlaybooks } from "@ae/agent-runner";
import {
  type IntegrationsConfig,
  loadInfraConfig,
  loadIntegrationsConfig,
  rawConfig,
} from "@ae/config";
import type { CampaignAllocation } from "@ae/contracts";
import {
  allocateForTest,
  BudgetBook,
  clearSchemaCache,
  KeyRing,
  LocalBudgetPort,
  MapKv,
  pinHash,
  registerIntegrationTools,
  setKillSwitch,
  ToolRegistry,
} from "@ae/infra";
import { contactsFindNode, leadTask, seedTestOpportunity } from "@ae/nodes";
import { FakeKeyStore, FakeMcpToolClient } from "@ae/ports";
import type { Storage } from "@ae/storage";
import { openSqliteStorage } from "@ae/storage/sqlite";
import { defaultContext, SourceRegistry } from "@ae/verification";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { outboundClients } from "./outbound-clients.ts";

/**
 * Outbound Phase 8 step 0 (Archie, 2026-12-07; no spend): the real treg, NeverBounce and Gemini clients
 * are wired into the Worker (outbound-clients.ts, used by runtime-worker.ts) behind the existing kill
 * switches. The test: with every key saved and the kill switches on, ZERO external calls are made. A
 * spy stands in for `fetch` (the clients' own and the global one); nothing reaches the network.
 *
 * A control proves the spy would see a call: with the kill switch off, the same lookup reaches it (with
 * the key injected by the registry), answered by the spy, never by the internet.
 */

const FIX = join(import.meta.dirname, "../../../packages/ports/fixtures");
const fx = (p: string) => JSON.parse(readFileSync(join(FIX, p), "utf8")) as { body: unknown };
const catalog = (id: string) =>
  (JSON.parse(readFileSync(join(FIX, `treg/catalog-${id}.json`), "utf8")) as { input: unknown })
    .input;
const infra = loadInfraConfig();
const NOW = new Date("2026-12-07T10:00:00Z");
const US = "us-fl:bayshore-plumbing";
const DOMAIN = "bayshoreplumbing.com";
const KEYS = {
  TREG_API_TOKEN: "treg-planted-token-0123456789abcdef",
  NEVERBOUNCE_API_KEY: "PLANTED_NEVERBOUNCE_KEY_123",
  GEMINI_API_KEY: "PLANTED_GEMINI_KEY_0123456789",
};

let storage: Storage;
let ring: KeyRing;
/** Every request the spy saw: host + path only (a NeverBounce URL carries its key in the query). */
let seen: string[];
let spy: ReturnType<typeof vi.fn>;
let globalSpy: ReturnType<typeof vi.spyOn>;

const json = (body: unknown, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify(body), {
    status: 200,
    headers: { "content-type": "application/json", ...headers },
  });

/** Stands in for the internet: records, then answers from fixtures. */
function fakeInternet(input: string | URL | Request): Promise<Response> {
  const url = new URL(typeof input === "string" ? input : input instanceof URL ? input : input.url);
  seen.push(`${url.host}${url.pathname}`);
  const path = url.pathname;
  if (url.host === "treg.to" && path.startsWith("/catalog/endpoints/"))
    return Promise.resolve(
      json({ endpoint: { input: catalog(decodeURIComponent(path.split("/").pop() as string)) } }),
    );
  if (url.host === "treg.to" && path === "/call/treg.people.search")
    return Promise.resolve(
      json(fx("treg/people-search-hit.json").body, { "X-Treg-Cost-Micro": "3000" }),
    );
  if (url.host === "treg.to" && path === "/call/treg.people.email.find")
    return Promise.resolve(
      json(
        {
          output: { email: `maria@${DOMAIN}`, confidence: 0.95, verified: true },
          raw: null,
          _treg: { served_by: "tomba", domain_match: true },
        },
        { "X-Treg-Cost-Micro": "950" },
      ),
    );
  return Promise.resolve(new Response("not here", { status: 404 }));
}

async function pinned(): Promise<IntegrationsConfig> {
  const raw = structuredClone(rawConfig.integrations) as IntegrationsConfig;
  for (const sv of raw.servers.filter((x) => x.server.startsWith("treg_")))
    for (const t of sv.tools) t.schema_sha256 = await pinHash(catalog(t.remote_tool));
  return loadIntegrationsConfig(raw);
}

/** The registry as the Worker builds it, but over the pinned config so the kill switch is what stops it. */
async function registry(): Promise<ToolRegistry> {
  clearSchemaCache();
  const tools = new ToolRegistry(storage, infra);
  tools.keys = ring;
  tools.budget = new LocalBudgetPort(new BudgetBook(new MapKv()));
  const sources = new SourceRegistry({ storage, fetchers: {} });
  await sources.sync();
  for (const s of ["treg_local_business", "treg_people", "neverbounce"])
    await sources.connect(s, "phase 8 step 0 test");
  registerIntegrationTools(tools, {
    storage,
    mcp: new FakeMcpToolClient(),
    rest: outboundClients(ring, spy as unknown as typeof fetch).rest,
    sources,
    config: await pinned(),
  });
  return tools;
}

async function usLead() {
  const run = (await storage.runs.start({ kind: "phase8-step0" })).run_id;
  await storage.vault.businesses.putMany([
    {
      business_id: US,
      name: "Bayshore Plumbing",
      name_normalised: "bayshore plumbing",
      market: "US",
      region: "FL",
      status: "active",
      company_type: null,
      industry_code: null,
      size_band: null,
      primary_domain: DOMAIN,
      merged_into: null,
      source_run_id: run,
    },
  ]);
  await seedTestOpportunity(storage);
  await allocateForTest(storage, infra, [US], {
    target: { opportunity_id: "opp_test", version: 1 },
    campaign: "phase8_step0",
    state: "queued",
    synthetic: false,
  });
  const a = (await storage.campaignAllocations.forBusiness(US))[0] as CampaignAllocation;
  return { a, task: await leadTask(storage, a) };
}

beforeEach(async () => {
  storage = await openSqliteStorage(":memory:");
  const store = new FakeKeyStore();
  for (const [k, v] of Object.entries(KEYS)) await store.put(k, v);
  ring = new KeyRing(store, storage);
  seen = [];
  spy = vi.fn(fakeInternet);
  globalSpy = vi.spyOn(globalThis, "fetch").mockImplementation(fakeInternet as typeof fetch);
});

afterEach(() => {
  globalSpy.mockRestore();
});

describe("Phase 8 step 0: real clients wired, kill switches on → zero external calls", () => {
  it("passes: building the clients makes no call and reads no key", async () => {
    const reads = vi.spyOn(ring, "forTool");
    const c = outboundClients(ring, spy as unknown as typeof fetch);
    expect(c.rest.name).toBe("rest-router");
    expect(reads).not.toHaveBeenCalled();
    expect(seen).toEqual([]);
  });

  it("passes: keys saved, kill switches on: contacts_find and verify are dry runs; nothing goes out", async () => {
    // The shipped default: the global kill switch is on.
    expect(infra.kill_switch_default_on).toBe(true);
    const { task } = await usLead();
    const tools = await registry();
    const r = await contactsFindNode(
      { business_id: US, opportunity_id: "opp_test" },
      {
        storage,
        ctx: defaultContext(),
        now: () => NOW,
        synthetic: false,
        lane: "paid_own_use",
        run_id: task.task_id,
        tools,
        task,
      },
      { title_targets: { primary: "Owner", backup: "Managing Director" } },
    );
    expect(r.status === "done" && r.output).toMatchObject({
      searches: 2,
      calls: 2,
      dry_run_calls: 2,
      named_found: 0,
    });
    const nb = await tools.call(
      "verify_email",
      { email: `info@${DOMAIN}` },
      {
        task,
        role: "researcher",
        step_tools: ["verify_email"],
        allocation: { business_id: US, opportunity_id: "opp_test" },
      },
    );
    expect(nb.dry_run).toBe(true);
    expect(seen).toEqual([]);
    expect(spy).not.toHaveBeenCalled();
    expect(globalSpy).not.toHaveBeenCalled();
  });

  it("passes: the scheduled jobs (map_cells, enrich_queue, origins) spend nothing and call nothing", async () => {
    const clients = outboundClients(ring, spy as unknown as typeof fetch);
    const gemini = vi.fn(clients.gemini);
    const service = new AgentService({
      storage,
      playbooks: await loadPlaybooks(join(import.meta.dirname, "../../../playbooks")),
      model: fakeModel(),
      keys: ring,
      rest: clients.rest,
    });
    const rt = {
      service,
      send: async () => {},
      refresh: async () => false,
      now: () => NOW,
      gemini,
      web: clients.web,
    };
    // (No seeded lead here: the service proposes opportunity #1 itself; the test above covers a lead.)
    await storage.offerResearch.create({
      offer_research_id: "or_step0",
      url: "https://offer.example.com/web",
      run_id: null,
      synthetic: false,
    });
    expect(await storage.offerResearch.queued()).toHaveLength(1);
    const map = (await handleJob(rt, { kind: "map_cells" })) as { skipped: string };
    expect(map.skipped).toMatch(/kill switch/);
    const enrich = (await handleJob(rt, { kind: "enrich_queue" })) as { skipped: string };
    expect(enrich.skipped).toMatch(/kill switch/);
    const origins = (await handleJob(rt, { kind: "origins" })) as { research: string };
    expect(origins.research).toMatch(/kill switch on/);
    // The Gemini client isn't even built (its key isn't read) while the switches are on.
    expect(gemini).not.toHaveBeenCalled();
    expect(await storage.offerResearch.queued()).toHaveLength(1);
    expect(seen).toEqual([]);
    expect(spy).not.toHaveBeenCalled();
    expect(globalSpy).not.toHaveBeenCalled();
  });

  it("passes: a playbook's own switch stops research even with the global switch off", async () => {
    await setKillSwitch(storage, "global", false, "test");
    await setKillSwitch(storage, { playbook: "icp_research" }, true, "test");
    const clients = outboundClients(ring, spy as unknown as typeof fetch);
    const gemini = vi.fn(clients.gemini);
    const service = new AgentService({
      storage,
      playbooks: await loadPlaybooks(join(import.meta.dirname, "../../../playbooks")),
      model: fakeModel(),
      keys: ring,
      rest: clients.rest,
    });
    await storage.offerResearch.create({
      offer_research_id: "or_step0b",
      url: "https://offer.example.com/web",
      run_id: null,
      synthetic: false,
    });
    const rt = {
      service,
      send: async () => {},
      refresh: async () => false,
      now: () => NOW,
      gemini,
      web: clients.web,
    };
    const origins = (await handleJob(rt, { kind: "origins" })) as { research: string };
    expect(origins.research).toMatch(/kill switch on/);
    expect(gemini).not.toHaveBeenCalled();
    expect(seen).toEqual([]);
  });

  it("control: with the kill switch off, the same lookup reaches the (spied) network, key injected by the registry", async () => {
    await setKillSwitch(storage, "global", false, "test: control");
    const { task } = await usLead();
    const tools = await registry();
    const r = await contactsFindNode(
      { business_id: US, opportunity_id: "opp_test" },
      {
        storage,
        ctx: defaultContext(),
        now: () => NOW,
        synthetic: false,
        lane: "paid_own_use",
        run_id: task.task_id,
        tools,
        task,
      },
      { title_targets: { primary: "Owner", backup: "Managing Director" } },
    );
    expect(r.status === "done" && r.output).toMatchObject({ dry_run_calls: 0, named_found: 1 });
    expect(seen).toContain("treg.to/call/treg.people.search");
    expect(seen).toContain("treg.to/call/treg.people.email.find");
    // The token went in its header on the call itself, never anywhere we keep.
    const call = spy.mock.calls.find(([u]) => String(u).includes("/call/treg.people.search"));
    const headers = new Headers((call?.[1] as RequestInit | undefined)?.headers);
    expect(headers.get("X-Treg-Token")).toBe(KEYS.TREG_API_TOKEN);
    expect(headers.get("X-Treg-Route-Max-Cost")).toMatch(/^0\.0\d$/);
    // Only the clients' own fetch was used, never the global one.
    expect(globalSpy).not.toHaveBeenCalled();
  });
});
