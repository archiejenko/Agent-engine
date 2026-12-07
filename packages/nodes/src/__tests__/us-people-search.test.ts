import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
  type IntegrationsConfig,
  loadInfraConfig,
  loadIntegrationsConfig,
  rawConfig,
} from "@ae/config";
import type { CampaignAllocation, Contact } from "@ae/contracts";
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
import { FakeKeyStore, FakeMcpToolClient, FakeRestToolClient } from "@ae/ports";
import type { Storage } from "@ae/storage";
import { openSqliteStorage } from "@ae/storage/sqlite";
import { defaultContext, SourceRegistry } from "@ae/verification";
import { beforeEach, describe, expect, it } from "vitest";
import { contactsFindNode, precheckContact, verifyEmailNode } from "../contacts.ts";
import { titleTargetsFor } from "../origins.ts";
import { US_CONTACT_CAP, usContactCost } from "../phase8.ts";
import { leadTask } from "../queue.ts";
import { seedTestOpportunity } from "../testing.ts";
import type { ToolsEnv } from "../types.ts";

/**
 * Known bias #50 fix (Archie, 2026-12-07): a US business with a business-controlled domain gets a
 * named lookup. contacts_find runs treg's people search on that domain for the campaign's primary
 * title (the backup only when the primary finds nobody), then the people finder for the name it
 * found. The address only passes under D12 (finder verified, confidence ≥ 0.9, NeverBounce valid,
 * provenance recorded). Each call is capped at the existing contacts_find max_cost_gbp. Fakes only:
 * no network, no model, no real key.
 */

const FIX = join(import.meta.dirname, "../../../ports/fixtures");
const fx = (p: string) => JSON.parse(readFileSync(join(FIX, p), "utf8")) as { body: unknown };
const catalog = (id: string) =>
  (JSON.parse(readFileSync(join(FIX, `treg/catalog-${id}.json`), "utf8")) as { input: unknown })
    .input;
const infra = loadInfraConfig();
const US = "us-fl:bayshore-roofing";
const DOMAIN = "bayshoreroofing.com";
const NOW = new Date("2026-12-07T10:00:00Z");
const TITLES = { primary: "Owner", backup: "President" };

let storage: Storage;
let integrations: IntegrationsConfig;

async function pinnedConfig(): Promise<IntegrationsConfig> {
  const raw = structuredClone(rawConfig.integrations) as IntegrationsConfig;
  for (const sv of raw.servers.filter((x) => x.server.startsWith("treg_")))
    for (const t of sv.tools)
      if (t.remote_tool.startsWith("treg.people."))
        t.schema_sha256 = await pinHash(catalog(t.remote_tool));
  return loadIntegrationsConfig(raw);
}

interface Fake {
  /** Who the search lists, by title asked ([] = a miss). */
  byTitle?: Record<string, { full_name: string; title: string; company_domain: string | null }[]>;
  find?: { confidence?: number; verified?: boolean; email?: string; domain_match?: boolean };
  verify?: "valid" | "catchall";
}

function fakeRest(f: Fake = {}) {
  const byTitle = f.byTitle ?? {
    Owner: [{ full_name: "Maria Lopez", title: "Owner", company_domain: DOMAIN }],
  };
  return new FakeRestToolClient({
    treg_people: {
      "treg.people.search": {
        inputSchema: catalog("treg.people.search"),
        result: ({ body }: { body: Record<string, unknown> | null }) => ({
          output: { people: byTitle[String(body?.title)] ?? [], count: 0, next_cursor: null },
          raw: null,
          _treg: { served_by: "blitzapi" },
        }),
        cost_usd: 0.003,
      },
      "treg.people.email.find": {
        inputSchema: catalog("treg.people.email.find"),
        result: ({ body }: { body: Record<string, unknown> | null }) => ({
          output: {
            email:
              f.find?.email ??
              `${String(body?.full_name).split(" ")[0]?.toLowerCase()}@${String(body?.domain)}`,
            confidence: f.find?.confidence ?? 0.95,
            verified: f.find?.verified ?? true,
          },
          raw: { score: 95 },
          _treg: { served_by: "tomba", domain_match: f.find?.domain_match ?? true },
        }),
        cost_usd: 0.00095,
      },
    },
    neverbounce: {
      "single/check": {
        inputSchema: null,
        result: fx(`neverbounce/single-check-${f.verify ?? "valid"}.json`).body,
      },
    },
  });
}

async function registry(rest: FakeRestToolClient): Promise<ToolRegistry> {
  clearSchemaCache();
  const tools = new ToolRegistry(storage, infra);
  const store = new FakeKeyStore();
  await store.put("TREG_API_TOKEN", "treg-planted-token-0123456789abcdef");
  await store.put("NEVERBOUNCE_API_KEY", "PLANTED_KEY_VALUE_123");
  tools.keys = new KeyRing(store, storage);
  tools.budget = new LocalBudgetPort(new BudgetBook(new MapKv()));
  const sources = new SourceRegistry({ storage, fetchers: {} });
  await sources.sync();
  for (const s of ["treg_people", "neverbounce"]) await sources.connect(s, "bias #50 test");
  registerIntegrationTools(tools, {
    storage,
    mcp: new FakeMcpToolClient(),
    rest,
    sources,
    config: integrations,
  });
  return tools;
}

/** A US roofer with its own website domain (or none) and the free-mail address its listing shows. */
async function seedUs(o: { id?: string; domain?: string | null } = {}) {
  const id = o.id ?? US;
  const run = (await storage.runs.start({ kind: "bias50-test" })).run_id;
  await storage.vault.businesses.putMany([
    {
      business_id: id,
      name: "Bayshore Roofing",
      name_normalised: "bayshore roofing",
      market: "US",
      region: "FL",
      status: "active",
      company_type: null,
      industry_code: null,
      size_band: null,
      primary_domain: o.domain === undefined ? DOMAIN : o.domain,
      merged_into: null,
      source_run_id: run,
    },
  ]);
  return id;
}

async function envFor(tools: ToolRegistry, id: string): Promise<ToolsEnv> {
  await seedTestOpportunity(storage);
  await allocateForTest(storage, infra, [id], {
    target: { opportunity_id: "opp_test", version: 1 },
    campaign: `b50_${crypto.randomUUID().slice(0, 6)}`,
    state: "queued",
    synthetic: false,
  });
  const a = (await storage.campaignAllocations.forBusiness(id))[0] as CampaignAllocation;
  const task = await leadTask(storage, a);
  return {
    storage,
    ctx: defaultContext(),
    now: () => NOW,
    synthetic: false,
    lane: "paid_own_use",
    run_id: task.task_id,
    tools,
    task,
  };
}

const ids = (id = US) => ({ business_id: id, opportunity_id: "opp_test" });
const searches = (rest: FakeRestToolClient) =>
  rest.calls.filter((c) => c.tool === "treg.people.search");
const finds = (rest: FakeRestToolClient) =>
  rest.calls.filter((c) => c.tool === "treg.people.email.find");

/** contacts_find → verify_email → the comply pre-check (us@4), for the named contact found. */
async function sendable(env: ToolsEnv, id = US) {
  const named = (await storage.contacts.forBusiness(id)).find(
    (c) => c.kind === "named_person",
  ) as Contact;
  const v = await verifyEmailNode({ ...ids(id), contact_id: named.contact_id }, env);
  expect(v.status).toBe("done");
  const contact = (await storage.contacts.forBusiness(id)).find(
    (c) => c.contact_id === named.contact_id,
  ) as Contact;
  return precheckContact(storage, { business_id: id, contact, lane: "paid_own_use", now: NOW });
}

beforeEach(async () => {
  storage = await openSqliteStorage(":memory:");
  integrations = await pinnedConfig();
  await setKillSwitch(storage, "global", false, "test");
});

describe("bias #50: US named lookup on the business's own domain", () => {
  it("passes: primary title → name → verified address ≥ 0.9 → NeverBounce valid → sendable under us@4", async () => {
    await seedUs();
    const rest = fakeRest();
    const env = await envFor(await registry(rest), US);
    const r = await contactsFindNode(ids(), env, { title_targets: TITLES });
    expect(r.status).toBe("done");
    if (r.status !== "done") return;
    expect(r.output).toMatchObject({
      route: "email",
      searches: 1,
      found_title: "Owner",
      named_found: 1,
      chosen: { kind: "named_person", email: `maria@${DOMAIN}` },
    });
    // The search asked for the domain and the title only; limit and country are fixed by config.
    expect(searches(rest)[0]?.body).toEqual({
      company_domain: DOMAIN,
      title: "Owner",
      limit: 3,
      country: "US",
    });
    expect(finds(rest)[0]?.body).toEqual({ domain: DOMAIN, full_name: "Maria Lopez" });
    const named = (await storage.contacts.forBusiness(US)).find((c) => c.kind === "named_person");
    // Provenance (D12): source, tool, provider, fetched_at, plus the finder's own verdict.
    expect(named).toMatchObject({
      name: "Maria Lopez",
      title: "Owner",
      source_id: "treg_people",
      tool_id: "people_email_find",
      provider: "tomba",
      fetched_at: NOW.toISOString(),
      confidence: 0.95,
      provider_verified: true,
      market: "US",
    });
    const p = await sendable(env);
    expect(p).toMatchObject({ allow: true, pack: "us@4" });
  });

  it("passes: the backup title is searched only when the primary finds nobody", async () => {
    await seedUs();
    const rest = fakeRest({
      byTitle: {
        Owner: [],
        President: [{ full_name: "Sam Hill", title: "President", company_domain: DOMAIN }],
      },
    });
    const r = await contactsFindNode(ids(), await envFor(await registry(rest), US), {
      title_targets: TITLES,
    });
    expect(r.status === "done" && r.output).toMatchObject({
      searches: 2,
      found_title: "President",
      named_found: 1,
    });
    expect(searches(rest).map((c) => c.body?.title)).toEqual(["Owner", "President"]);
    // A primary hit never pays for the backup (first test: one search).
  });

  it("passes: no campaign titles → the US config pair (Owner, then President), whatever the size band", async () => {
    await seedUs();
    const rest = fakeRest({ byTitle: {} });
    const r = await contactsFindNode(ids(), await envFor(await registry(rest), US));
    expect(r.status === "done" && r.output).toMatchObject({ searches: 2, named_found: 0 });
    expect(searches(rest).map((c) => c.body?.title)).toEqual(["Owner", "President"]);
    expect(finds(rest)).toHaveLength(0);
  });

  it("fails: Managing Director is never searched for in the US; the UK size-band pairs are unchanged (Archie, 2026-12-07)", async () => {
    for (const band of [null, "micro", "small", "medium"])
      expect(titleTargetsFor(band, undefined, "US")).toEqual({
        primary: "Owner",
        backup: "President",
      });
    expect(titleTargetsFor(null, undefined, "UK")).toEqual({
      primary: "Owner",
      backup: "Managing Director",
    });
    expect(titleTargetsFor("small", undefined, "UK").primary).toBe("Managing Director");
    await seedUs({ id: "us-fl:bayshore-small" });
    const b = await storage.vault.businesses.get("us-fl:bayshore-small");
    await storage.vault.businesses.putMany([
      { ...(b as object), size_band: "small (10-49)" } as never,
    ]);
    const rest = fakeRest({ byTitle: {} });
    await contactsFindNode(
      ids("us-fl:bayshore-small"),
      await envFor(await registry(rest), "us-fl:bayshore-small"),
    );
    expect(searches(rest).map((c) => c.body?.title)).toEqual(["Owner", "President"]);
  });

  it("fails: a pattern-guessed address (provider not verified) is stored but never sendable", async () => {
    await seedUs();
    const env = await envFor(await registry(fakeRest({ find: { verified: false } })), US);
    await contactsFindNode(ids(), env, { title_targets: TITLES });
    const p = await sendable(env);
    expect(p.allow).toBe(false);
    expect(p.blocked_by).toContain("us.named_contact");
  });

  it("fails: the finder's confidence below 0.9 is never sendable", async () => {
    await seedUs();
    const env = await envFor(await registry(fakeRest({ find: { confidence: 0.89 } })), US);
    await contactsFindNode(ids(), env, { title_targets: TITLES });
    const p = await sendable(env);
    expect(p.allow).toBe(false);
    expect(p.blocked_by).toContain("us.named_contact");
  });

  it("fails: NeverBounce catch-all is never sendable", async () => {
    await seedUs();
    const env = await envFor(await registry(fakeRest({ verify: "catchall" })), US);
    await contactsFindNode(ids(), env, { title_targets: TITLES });
    expect((await sendable(env)).allow).toBe(false);
  });

  it("fails: a listed person at another company is never looked up; an off-domain address is never kept", async () => {
    await seedUs();
    const rest = fakeRest({
      byTitle: {
        Owner: [{ full_name: "Pat Other", title: "Owner", company_domain: "otherroofing.com" }],
        President: [],
      },
    });
    const r = await contactsFindNode(ids(), await envFor(await registry(rest), US), {
      title_targets: TITLES,
    });
    expect(r.status === "done" && r.output.named_found).toBe(0);
    expect(finds(rest)).toHaveLength(0);

    const rest2 = fakeRest({ find: { email: "maria@gmail.com", domain_match: false } });
    const id2 = await seedUs({ id: "us-fl:bayshore-two" });
    const r2 = await contactsFindNode(ids(id2), await envFor(await registry(rest2), id2), {
      title_targets: TITLES,
    });
    expect(r2.status === "done" && r2.output.named_found).toBe(0);
  });

  it("fails: no business-controlled domain (free-mail or social only) → no search at all", async () => {
    const id = await seedUs({ domain: null });
    await storage.vault.externalIds.putMany([
      {
        business_id: id,
        scheme: "domain",
        value: "facebook.com",
        source_id: "treg_local_business",
        confidence: 0.7,
        fetched_at: NOW.toISOString(),
      },
    ]);
    // The free-mail address the business publishes on its own listing (D10: sendable as a business
    // address), but never a domain to search people on.
    await storage.contacts.putMany([
      {
        contact_id: "ct_listing_gmail",
        business_id: id,
        kind: "role_address",
        email: "bayshoreroofing@gmail.com",
        email_verified: "unknown",
        verifier_source_id: null,
        name: null,
        title: null,
        recipient_type: "unknown",
        source_id: "treg_local_business",
        lane: "paid_own_use",
        confidence: 0.7,
        market: "US",
        region: "FL",
        fetched_at: NOW.toISOString(),
        synthetic: false,
      },
    ]);
    const rest = fakeRest();
    const r = await contactsFindNode(ids(id), await envFor(await registry(rest), id), {
      title_targets: TITLES,
    });
    expect(r.status === "done" && r.output.searches).toBe(0);
    expect(rest.calls).toHaveLength(0);
  });

  it("fails: a UK business never runs the US search", async () => {
    const UK = "gb-ch:44445555";
    const run = (await storage.runs.start({ kind: "bias50-test" })).run_id;
    await storage.vault.businesses.putMany([
      {
        business_id: UK,
        name: "EXAMPLE LIMITED",
        name_normalised: "example",
        market: "UK",
        region: "ENG",
        status: "active",
        company_type: "ltd",
        industry_code: "43220",
        size_band: null,
        primary_domain: "example.co.uk",
        merged_into: null,
        source_run_id: run,
      },
    ]);
    const rest = fakeRest();
    const r = await contactsFindNode(ids(UK), await envFor(await registry(rest), UK), {
      title_targets: TITLES,
    });
    expect(r.status === "done" && r.output.searches).toBe(0);
    expect(searches(rest)).toHaveLength(0);
  });

  it("cap: each call carries the existing contacts_find cap; at most two searches and one find per business", async () => {
    const tools = integrations.servers.flatMap((s) => s.tools);
    const search = tools.find((t) => t.name === "people_search");
    const find = tools.find((t) => t.name === "people_email_find");
    expect(search?.max_cost_gbp).toBe(find?.max_cost_gbp);
    expect(search?.requires_allocation).toBe("contacts_find");
    await seedUs();
    const rest = fakeRest({ byTitle: {} });
    await contactsFindNode(ids(), await envFor(await registry(rest), US), {
      title_targets: TITLES,
    });
    expect(searches(rest)).toHaveLength(2);
    for (const c of searches(rest))
      expect(c.header_values).toMatchObject({
        "X-Treg-Route-Max-Cost": expect.stringMatching(/^0\.0\d$/),
        "X-Treg-Route-Strict-Filters": "1",
        "X-Treg-Route-Waterfall": "0",
      });
    // Found earlier: never paid for twice. (Another domain: the registry would serve the same search
    // for the same domain from its cache.)
    const id2 = await seedUs({ id: "us-fl:bayshore-two", domain: "bayshore-two.com" });
    const rest2 = fakeRest({
      byTitle: { Owner: [{ full_name: "Ana Ruiz", title: "Owner", company_domain: null }] },
    });
    const env = await envFor(await registry(rest2), id2);
    await contactsFindNode(ids(id2), env, { title_targets: TITLES });
    await contactsFindNode(ids(id2), env, { title_targets: TITLES });
    expect(searches(rest2)).toHaveLength(1);
    expect(finds(rest2)).toHaveLength(1);
  });

  it("Gate A figure: the actual average cost per US business comes from the cost ledger, within 3 calls / £0.12", async () => {
    await seedUs();
    const id2 = await seedUs({ id: "us-fl:bayshore-two", domain: "bayshore-two.com" });
    // Business 1: both titles miss (2 searches). Business 2: the owner is found (1 search + 1 find).
    const miss = fakeRest({ byTitle: {} });
    await contactsFindNode(ids(), await envFor(await registry(miss), US), {
      title_targets: TITLES,
    });
    const hit = fakeRest({
      byTitle: { Owner: [{ full_name: "Ana Ruiz", title: "Owner", company_domain: null }] },
    });
    await contactsFindNode(ids(id2), await envFor(await registry(hit), id2), {
      title_targets: TITLES,
    });
    const window = { from: "2000-01-01", to: "2100-01-01" };
    const live = (await storage.costEvents.range(window)).filter(
      (e) => e.node_id === "contacts_find" && !e.dry_run,
    );
    const total = live.reduce((t, e) => t + e.amount_gbp, 0);
    const c = await usContactCost(storage, window);
    expect(c).toMatchObject({ businesses: 2, calls: 4, max_calls_per_business: 2, over_cap: [] });
    expect(total).toBeGreaterThan(0);
    expect(c.cost_gbp).toBeCloseTo(total, 10);
    expect(c.avg_gbp_per_business).toBeCloseTo(total / 2, 10);
    expect(c.max_gbp_per_business).toBeLessThanOrEqual(US_CONTACT_CAP.gbp);
  });

  it("fails: dry-run, synthetic, UK and other nodes' costs never count; a business over the cap is named", async () => {
    const row = (o: Record<string, unknown>) => ({
      event_id: crypto.randomUUID(),
      at: "2026-12-07T10:00:00.000Z",
      run_id: null,
      graph_id: null,
      graph_version: null,
      node_id: "contacts_find",
      task_id: "t",
      opportunity_id: null,
      revenue_path: null,
      shape_fingerprint: null,
      mode: "live" as const,
      category: "tool" as const,
      unit: "call:people_search",
      quantity: 1,
      unit_price_gbp: 0.04,
      amount_gbp: 0.04,
      price_table_version: "test",
      synthetic: false,
      dry_run: false,
      business_id: "us-fl:a",
      ...o,
    });
    await storage.costEvents.add(row({ dry_run: true, amount_gbp: 0 }));
    await storage.costEvents.add(row({ synthetic: true }));
    await storage.costEvents.add(row({ business_id: "gb-ch:12345678" }));
    await storage.costEvents.add(row({ node_id: "verify_email" }));
    await storage.costEvents.add(row({ mode: "sandbox" }));
    const window = { from: "2000-01-01", to: "2100-01-01" };
    expect(await usContactCost(storage, window)).toMatchObject({
      businesses: 0,
      calls: 0,
      avg_gbp_per_business: null,
    });
    for (let i = 0; i < 4; i++) await storage.costEvents.add(row({}));
    const c = await usContactCost(storage, window);
    expect(c).toMatchObject({ businesses: 1, calls: 4, over_cap: ["us-fl:a"] });
    expect(c.avg_gbp_per_business).toBeCloseTo(0.16, 10);
  });

  it("fails: without an allocation nothing is searched (the hard gate)", async () => {
    await seedUs();
    const rest = fakeRest();
    const tools = await registry(rest);
    await seedTestOpportunity(storage);
    const r = await contactsFindNode(ids(), {
      storage,
      ctx: defaultContext(),
      now: () => NOW,
      synthetic: false,
      lane: "paid_own_use",
      run_id: "run_x",
      tools,
      task: undefined as never,
    });
    expect(r.status === "failed" && r.failure).toBe("not_allocated");
    expect(rest.calls).toHaveLength(0);
  });
});
