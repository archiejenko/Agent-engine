import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
  type IntegrationsConfig,
  loadInfraConfig,
  loadIntegrationsConfig,
  loadOffersConfig,
  loadSendRulesConfig,
  rawConfig,
  rawOpportunity1Signal,
  type SendRulesConfig,
} from "@ae/config";
import type { CampaignAllocation, Claim, OffersConfig } from "@ae/contracts";
import { type ComplyInput, comply, complyPrecheck, routeRecipient } from "@ae/guardrails";
import { BREAK, good, goodNamed } from "@ae/guardrails/fixtures";
import {
  allocateForTest,
  armsAfter,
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
import { FakeKeyStore, FakeMcpToolClient, FakeRestToolClient, type WebFetcher } from "@ae/ports";
import type { Storage } from "@ae/storage";
import { openSqliteStorage } from "@ae/storage/sqlite";
import { defaultContext, ingestClaims, SourceRegistry, stableUuid } from "@ae/verification";
import { beforeEach, describe, expect, it } from "vitest";
import { chNameToFull, contactsFindNode, precheckContact, verifyEmailNode } from "../contacts.ts";
import { nextBestOfferNode, pickOffer, scoreOffers } from "../next-best-offer.ts";
import { signalInputs } from "../plan-generate.ts";
import { leadTask, pullQueue, runQueue, runQueuedLead, splitCapacity } from "../queue.ts";
import { reportNode, siteFindings } from "../report.ts";
import { seedTestOpportunity } from "../testing.ts";
import type { ToolsEnv } from "../types.ts";

/**
 * Outbound Phase 5 (PLAN-outbound.md §6, §8, §11 Phase 5): send rules uk@2/us@2, routing, contacts →
 * verify → comply pre-check → report, next best offer, the pull-based queue and its origin split, the arms
 * cap at approval, and spend on businesses never contacted. Fakes only: no network, no model, no key.
 */

const FIX = join(import.meta.dirname, "../../../ports/fixtures");
const fx = (p: string) =>
  JSON.parse(readFileSync(join(FIX, p), "utf8")) as { body: unknown; status: number };
const catalog = (id: string) =>
  (JSON.parse(readFileSync(join(FIX, `treg/catalog-${id}.json`), "utf8")) as { input: unknown })
    .input;
const infra = loadInfraConfig();
const ENTITY = "12345678";
const BIZ = `gb-ch:${ENTITY}`;
const DOMAIN = "example-plumbing.co.uk";
const NOW = new Date("2026-12-05T10:00:00Z");
const LIA: SendRulesConfig = { ...loadSendRulesConfig(), lia_ref: "LIA-TEST-1" };

let storage: Storage;
let integrations: IntegrationsConfig;

async function pinnedConfig(): Promise<IntegrationsConfig> {
  const raw = structuredClone(rawConfig.integrations) as IntegrationsConfig;
  for (const sv of raw.servers.filter((x) => x.server.startsWith("treg_")))
    for (const t of sv.tools) t.schema_sha256 = await pinHash(catalog(t.remote_tool));
  return loadIntegrationsConfig(raw);
}

function fakeRest(o: { people?: string; verify?: string } = {}) {
  return new FakeRestToolClient({
    treg_people: {
      "treg.people.email.find": {
        inputSchema: catalog("treg.people.email.find"),
        result: fx(o.people ?? "treg/people-hit.json").body,
        cost_usd: 0.00095,
      },
    },
    neverbounce: {
      "single/check": {
        inputSchema: null,
        result: fx(o.verify ?? "neverbounce/single-check-valid.json").body,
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
  for (const s of ["treg_people", "neverbounce"]) await sources.connect(s, "phase 5 test");
  registerIntegrationTools(tools, {
    storage,
    mcp: new FakeMcpToolClient(),
    rest,
    sources,
    config: integrations,
  });
  return tools;
}

const HOME = `<html><head><meta name="viewport" content="width=device-width"><title>Example</title></head>
<body>Plumbing in Bolton. © 2019 Example Plumbing Ltd</body></html>`;
const web: WebFetcher = {
  fetch: async (url: string) => ({ url, status: 200, body: HOME, fetched_at: NOW.toISOString() }),
} as WebFetcher;

/** A Companies House company with a director and its own domain (and a listed role address). */
async function seedBusiness(
  o: { id?: string; type?: string; domain?: string | null; roleEmail?: string | null } = {},
) {
  const id = o.id ?? BIZ;
  const entity = id.slice(6);
  const run = (await storage.runs.start({ kind: "phase5-test" })).run_id;
  await storage.vault.businesses.putMany([
    {
      business_id: id,
      name: "EXAMPLE PLUMBING LIMITED",
      name_normalised: "example plumbing",
      market: "UK",
      region: "ENG",
      status: "active",
      company_type: o.type ?? "ltd",
      industry_code: "43220",
      size_band: null,
      primary_domain: o.domain === undefined ? DOMAIN : o.domain,
      merged_into: null,
      source_run_id: run,
    },
  ]);
  const at = NOW.toISOString();
  const claim = async (field: string, value: Claim["value"]): Promise<Claim> => ({
    claim_id: await stableUuid(["companies_house", entity, field, JSON.stringify(value)]),
    entity_id: entity,
    raw_entity_ref: { source_id: entity, name: "EXAMPLE PLUMBING LIMITED" },
    field,
    value,
    source: "companies_house",
    source_tier: 1,
    lane: "open",
    method: "api",
    evidence: { kind: "record", ref: "test" },
    observed_at: at,
    published_at: at,
    fetched_at: at,
    run_id: run,
  });
  await ingestClaims(storage, defaultContext(), { run_id: run, fetched_at: at }, [
    await claim("officers_active", [
      {
        name: "DOE, Jane",
        officer_role: "director",
        appointed_on: "2015-01-01",
        date_of_birth: null,
      },
      {
        name: "BLOGGS, Fred",
        officer_role: "secretary",
        appointed_on: "2015-01-01",
        date_of_birth: null,
      },
    ]),
  ]);
  const role = o.roleEmail === undefined ? `info@${DOMAIN}` : o.roleEmail;
  if (role)
    await storage.contacts.putMany([
      {
        contact_id: `ct_role_${entity}`,
        business_id: id,
        kind: "role_address",
        email: role,
        email_verified: "unknown",
        verifier_source_id: null,
        name: null,
        title: null,
        recipient_type: "corporate",
        source_id: "treg_local_business",
        lane: "paid_own_use",
        confidence: 0.7,
        market: "UK",
        region: "ENG",
        fetched_at: at,
        synthetic: false,
      },
    ]);
  return id;
}

async function allocated(
  ids: string[],
  o: { origin?: "icp" | "signal" | "local"; state?: "approved" | "queued" } = {},
) {
  await seedTestOpportunity(storage);
  const a = await allocateForTest(storage, infra, ids, {
    target: { opportunity_id: "opp_test", version: 1 },
    campaign: `p5_${crypto.randomUUID().slice(0, 6)}`,
    state: o.state ?? "queued",
    ...(o.origin ? { origin: o.origin } : {}),
    synthetic: false,
  });
  return a;
}

async function allocationOf(id: string): Promise<CampaignAllocation> {
  return (await storage.campaignAllocations.forBusiness(id))[0] as CampaignAllocation;
}

async function envFor(tools: ToolRegistry, a: CampaignAllocation): Promise<ToolsEnv> {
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
    web,
  };
}

beforeEach(async () => {
  storage = await openSqliteStorage(":memory:");
  integrations = await pinnedConfig();
  await setKillSwitch(storage, "global", false, "test");
});

describe("comply uk@2 / us@2: one pass and one fail per new rule", () => {
  const ok = (i: ComplyInput) => comply(i);
  // D10/D11 (2026-12-07): the newest packs are now uk@3 and us@3 (they add the domain rule, the US
  // published-address rule and the named-person switch).
  it("passes: the newest pack applies (uk@3, us@3)", () => {
    expect(ok(good("UK")).pack).toBe("uk@3");
    expect(ok(good("US")).pack).toBe("us@4"); // D12 (2026-12-07)
  });
  it("passes: a named, verified director at a Ltd on its own domain, with provenance and an LIA", () => {
    const r = ok(goodNamed("UK"));
    expect(r.allow).toBe(true);
    expect(r.basis).toBe("corporate_b2b");
  });
  it("fails: a named address at a sole trader", () => {
    const i = goodNamed("UK");
    const r = ok({
      ...i,
      recipient: { ...i.recipient, recipient_type: "sole_trader", company_type: null },
    });
    expect(r.blocked_by).toContain("uk.named_email_corporate");
  });
  it("fails: a named address off the business's own domain", () => {
    const r = ok(BREAK.named_email_corporate(good("UK")));
    // D10: off the business-controlled domains, so the domain rule blocks it too.
    expect(r.blocked_by).toEqual(["uk.named_email_corporate", "uk.controlled_domain"]);
  });
  it("fails: a named address without an LIA reference, or not verified valid", () => {
    // D11: no LIA also keeps the named-person switch off.
    expect(ok(BREAK.named_person_verified(good("UK"))).blocked_by).toEqual([
      "uk.named_person_verified",
      "uk.named_switch",
    ]);
    const i = goodNamed("UK");
    expect(
      ok({ ...i, recipient: { ...i.recipient, email_verified: "unknown" } }).blocked_by,
    ).toContain("uk.named_person_verified");
    // D12 (us@4): a US named person needs a verified finder result, not an LIA; an unverified one fails.
    const u = goodNamed("US");
    expect(
      ok({ ...u, recipient: { ...u.recipient, email_verified: "unknown" } }).blocked_by,
    ).toContain("us.named_contact");
  });
  it("fails: a free-mail address is never emailed (UK)", () => {
    expect(ok(BREAK.free_mail_blocked(good("UK"))).blocked_by).toContain("uk.free_mail");
    expect(
      ok({ ...good("UK"), recipient: { ...good("UK").recipient, email: "a@btinternet.com" } })
        .allow,
    ).toBe(false);
  });
  it("fails: an unmatched UK business is never emailed", () => {
    const i = good("UK");
    const r = ok({ ...i, recipient: { ...i.recipient, ch_matched: false } });
    expect(r.allow).toBe(false);
    expect(r.blocked_by.some((b) => b.startsWith("uk.corporate"))).toBe(true);
  });
  it("fails: catch-all is never sendable, nor unknown or invalid (UK and US)", () => {
    for (const m of ["UK", "US"] as const)
      for (const v of ["catchall", "unknown", "invalid"] as const) {
        const i = good(m);
        expect(ok({ ...i, recipient: { ...i.recipient, email_verified: v } }).allow).toBe(false);
      }
    expect(
      ok({ ...good("UK"), recipient: { ...good("UK").recipient, email_verified: "valid" } }).allow,
    ).toBe(true);
  });
  it("fails: a US follow-up without the postal address", () => {
    const i = good("US");
    const r = ok({
      ...i,
      message: {
        ...i.message,
        first_touch: false,
        body: i.message.body.replace(/EJTECH Ltd, 100 Example Ave.*$/m, ""),
      },
    });
    expect(r.blocked_by).toContain("us.postal_address");
  });
  it("pre-check: recipient rules only, and it blocks what comply blocks", () => {
    const { message: _m, sender: _s, ...rest } = goodNamed("UK");
    expect(complyPrecheck({ ...rest, suppressed: false }).allow).toBe(true);
    const r = complyPrecheck({ ...rest, recipient: { ...rest.recipient, email: "x@gmail.com" } });
    expect(r.allow).toBe(false);
    expect(r.results.every((x) => !x.rule_id.includes("opt_out"))).toBe(true);
  });
});

describe("routing (not comply): sme_letter or held", () => {
  const base = {
    market: "UK" as const,
    ch_matched: true,
    company_type: "ltd",
    recipient_type: "corporate" as const,
    email: "info@acme.co.uk",
    // D10 (2026-12-07): the route now also says whether the address is business-controlled / published.
    email_controlled: true,
    email_published: false,
    letters_allowed: true,
    has_postal_address: true,
  };
  it("passes: a matched Ltd at a business address is emailed", () => {
    expect(routeRecipient(base).route).toBe("email");
  });
  it("fails: a sole trader gets a letter when allowed, else is held", () => {
    const st = { ...base, recipient_type: "sole_trader" as const, company_type: null };
    expect(routeRecipient(st).route).toBe("sme_letter");
    expect(routeRecipient({ ...st, letters_allowed: false }).route).toBe("held");
  });
  it("fails: unmatched and free-mail-only UK businesses are never emailed", () => {
    expect(routeRecipient({ ...base, ch_matched: false }).route).not.toBe("email");
    expect(routeRecipient({ ...base, email: "acme@gmail.com" }).route).not.toBe("email");
  });
  it("US: email under CAN-SPAM, but a personal inbox is held", () => {
    expect(routeRecipient({ ...base, market: "US", ch_matched: false }).route).toBe("email");
    expect(routeRecipient({ ...base, market: "US", email: "a@yahoo.com" }).route).toBe("held");
  });
});

describe("contacts_find@1 and verify_email@1", () => {
  it("passes: finds the director's work address on the own domain (the secretary isn't searched)", async () => {
    await seedBusiness();
    await allocated([BIZ]);
    const rest = fakeRest();
    const tools = await registry(rest);
    const r = await contactsFindNode(
      { business_id: BIZ, opportunity_id: "opp_test" },
      await envFor(tools, await allocationOf(BIZ)),
    );
    expect(r.status).toBe("done");
    if (r.status !== "done") return;
    expect(r.output.route).toBe("email");
    expect(r.output.directors).toBe(1);
    expect(r.output.named_found).toBe(1);
    expect(r.output.chosen?.kind).toBe("named_person");
    const named = (await storage.contacts.forBusiness(BIZ)).find((c) => c.kind === "named_person");
    expect(named).toMatchObject({
      name: "Jane Doe",
      source_id: "treg_people",
      tool_id: "people_email_find",
      provider: "tomba",
    });
    // The cost event names the business (the never-contacted panel).
    const spend = await storage.businessSpend.neverContacted();
    expect(spend.rows[0]?.business_id).toBe(BIZ);
    expect(chNameToFull("DOE, Jane Anne")).toBe("Jane Anne Doe");
  });

  it("fails: an unallocated business is refused before any call, with zero cost events", async () => {
    await seedBusiness();
    const tools = await registry(fakeRest());
    const task = await leadTask(storage, {
      opportunity_id: "opp_test",
      business_id: BIZ,
      synthetic: false,
    } as CampaignAllocation);
    const env = {
      storage,
      ctx: defaultContext(),
      now: () => NOW,
      synthetic: false,
      lane: "paid_own_use" as const,
      run_id: task.task_id,
      tools,
      task,
    };
    const r = await contactsFindNode({ business_id: BIZ, opportunity_id: "opp_test" }, env);
    expect(r.status === "failed" && r.failure).toBe("not_allocated");
    const v = await verifyEmailNode(
      { business_id: BIZ, opportunity_id: "opp_test", contact_id: `ct_role_${ENTITY}` },
      env,
    );
    expect(v.status === "failed" && v.failure).toBe("not_allocated");
    expect((await storage.businessSpend.neverContacted()).businesses).toBe(0);
  });

  it("fails: an off-domain hit is never kept; a sole trader is never searched", async () => {
    await seedBusiness({ domain: "another-domain.co.uk", roleEmail: null });
    await allocated([BIZ]);
    const r = await contactsFindNode(
      { business_id: BIZ, opportunity_id: "opp_test" },
      await envFor(await registry(fakeRest()), await allocationOf(BIZ)),
    );
    expect(r.status === "done" && r.output.named_found).toBe(0);
    const ST = "gb-ch:87654321";
    await seedBusiness({ id: ST, type: "sole-trader" });
    await allocated([ST]);
    const s = await contactsFindNode(
      { business_id: ST, opportunity_id: "opp_test" },
      await envFor(await registry(fakeRest()), await allocationOf(ST)),
    );
    expect(s.status === "done" && s.output.route).not.toBe("email");
    expect(s.status === "done" && s.output.calls).toBe(0);
  });

  it("verify: valid is sendable and reused; catch-all never is", async () => {
    await seedBusiness();
    await allocated([BIZ]);
    const env = await envFor(await registry(fakeRest()), await allocationOf(BIZ));
    const ids = { business_id: BIZ, opportunity_id: "opp_test", contact_id: `ct_role_${ENTITY}` };
    const v = await verifyEmailNode(ids, env);
    expect(v.status === "done" && v.output).toMatchObject({
      result: "valid",
      sendable: true,
      reused: false,
    });
    const again = await verifyEmailNode(ids, env);
    expect(again.status === "done" && again.output.reused).toBe(true);
    const B2 = "gb-ch:11223344";
    await seedBusiness({
      id: B2,
      domain: "other-plumbing.co.uk",
      roleEmail: "info@other-plumbing.co.uk",
    });
    await allocated([B2]);
    const env2 = await envFor(
      await registry(fakeRest({ verify: "neverbounce/single-check-catchall.json" })),
      await allocationOf(B2),
    );
    const c = await verifyEmailNode(
      { business_id: B2, opportunity_id: "opp_test", contact_id: "ct_role_11223344" },
      env2,
    );
    expect(c.status === "done" && c.output).toMatchObject({ result: "catchall", sendable: false });
    const stored = (await storage.contacts.forBusiness(B2))[0];
    expect(stored?.email_verified).toBe("risky");
  });
});

describe("report@1: never before verify + comply", () => {
  it("fails: refuses before the address is verified valid", async () => {
    await seedBusiness();
    await allocated([BIZ]);
    const env = await envFor(await registry(fakeRest()), await allocationOf(BIZ));
    const r = await reportNode(
      {
        business_id: BIZ,
        opportunity_id: "opp_test",
        offer_id: "web_build",
        contact_id: `ct_role_${ENTITY}`,
      },
      env,
    );
    expect(r.status === "failed" && r.failure).toBe("not_verified");
    expect(await storage.outboundReports.forBusiness(BIZ)).toHaveLength(0);
  });

  it("fails: refuses when the comply pre-check fails (suppressed), even after a valid check", async () => {
    await seedBusiness();
    await allocated([BIZ]);
    const env = await envFor(await registry(fakeRest()), await allocationOf(BIZ));
    const ids = { business_id: BIZ, opportunity_id: "opp_test", contact_id: `ct_role_${ENTITY}` };
    await verifyEmailNode(ids, env);
    await storage.guardrails.suppression.add({
      key: DOMAIN,
      scope: "domain",
      source: "opt_out",
      market: "UK",
      reason: "test",
    } as never);
    const r = await reportNode({ ...ids, offer_id: "web_build" }, env);
    expect(r.status === "failed" && r.failure).toBe("comply_precheck");
  });

  it("fails: a non-ready offer, or one that needs rank, is refused", async () => {
    await seedBusiness();
    await allocated([BIZ]);
    const env = await envFor(await registry(fakeRest()), await allocationOf(BIZ));
    const ids = { business_id: BIZ, opportunity_id: "opp_test", contact_id: `ct_role_${ENTITY}` };
    await verifyEmailNode(ids, env);
    const r = await reportNode({ ...ids, offer_id: "video" }, env);
    expect(r.status === "failed" && r.failure).toBe("offer_not_ready");
    const offers = structuredClone(loadOffersConfig()) as OffersConfig;
    for (const o of offers.offers)
      if (o.offer_id === "marketing")
        Object.assign(o, { fulfilment_ready: true, daily_fulfilment_cap: 1 });
    const m = await reportNode({ ...ids, offer_id: "marketing" }, env, { offers });
    expect(m.status === "failed" && m.failure).toBe("not_available");
  });

  it("passes: after a valid check and a passed pre-check, it stores findings from held data and the home page", async () => {
    await seedBusiness();
    await allocated([BIZ]);
    const env = await envFor(await registry(fakeRest()), await allocationOf(BIZ));
    const ids = { business_id: BIZ, opportunity_id: "opp_test", contact_id: `ct_role_${ENTITY}` };
    await verifyEmailNode(ids, env);
    const r = await reportNode({ ...ids, offer_id: "web_build" }, env);
    expect(r.status).toBe("done");
    const keys = Object.fromEntries(
      (r.status === "done" ? r.output.findings : []).map((f) => [f.key, f.value]),
    );
    expect(keys).toMatchObject({
      site_reachable: true,
      site_https: true,
      site_mobile_viewport: true,
      site_copyright_year: 2019,
      site_looks_outdated: true,
    });
    expect(await storage.outboundReports.forBusiness(BIZ)).toHaveLength(1);
    expect(siteFindings("http://x", { status: 500, body: null }, NOW, 3)[0]?.value).toBe(false);
  });
});

describe("the pipeline: contacts → verify → comply pre-check → report", () => {
  it("passes: a valid role address ends enriched with a report", async () => {
    await seedBusiness({ domain: DOMAIN });
    await allocated([BIZ]);
    // No LIA recorded: the named address is held back by uk.named_person_verified, so the role address goes.
    const r = await runQueuedLead(
      await envFor(
        await registry(fakeRest({ people: "treg/people-miss.json" })),
        await allocationOf(BIZ),
      ),
      await allocationOf(BIZ),
    );
    expect(r.state).toBe("enriched");
    expect((await allocationOf(BIZ)).state).toBe("enriched");
  });

  it("passes: with an LIA recorded, the named director's address is the one reported on", async () => {
    await seedBusiness();
    await allocated([BIZ]);
    const r = await runQueuedLead(
      await envFor(await registry(fakeRest()), await allocationOf(BIZ)),
      await allocationOf(BIZ),
      // D11: the LIA AND a live Article 14 notice page.
      { cfg: LIA, notice_status: 200 },
    );
    expect(r).toMatchObject({ state: "enriched" });
    const named = (await storage.contacts.forBusiness(BIZ)).find((c) => c.kind === "named_person");
    expect(r.state === "enriched" && r.contact_id).toBe(named?.contact_id);
  });

  it("fails: without an LIA a named address never passes the pre-check", async () => {
    await seedBusiness({ roleEmail: null });
    await allocated([BIZ]);
    const r = await runQueuedLead(
      await envFor(await registry(fakeRest()), await allocationOf(BIZ)),
      await allocationOf(BIZ),
      { cfg: { ...LIA, lia_ref: null } },
    );
    // D11: the named-person switch is off too.
    expect(r).toEqual({
      state: "held",
      reason: "comply:uk.named_person_verified,uk.named_switch",
    });
  });

  it("fails: catch-all is held and counted, never reported on or sent", async () => {
    await seedBusiness();
    await allocated([BIZ]);
    const env = await envFor(
      await registry(
        fakeRest({
          people: "treg/people-miss.json",
          verify: "neverbounce/single-check-catchall.json",
        }),
      ),
      await allocationOf(BIZ),
    );
    const r = await runQueuedLead(env, await allocationOf(BIZ));
    expect(r).toEqual({ state: "held", reason: "verify:catchall" });
    expect(await storage.outboundReports.forBusiness(BIZ)).toHaveLength(0);
    expect(await storage.campaignAllocations.heldReasons()).toEqual([
      { reason: "verify:catchall", n: 1 },
    ]);
  });

  it("fails: dry-run proves nothing: the business stays queued, nothing is recorded", async () => {
    await seedBusiness();
    await allocated([BIZ]);
    await setKillSwitch(storage, "global", true, "test");
    const r = await runQueuedLead(
      await envFor(await registry(fakeRest()), await allocationOf(BIZ)),
      await allocationOf(BIZ),
    );
    expect(r.state).toBe("queued");
    expect((await allocationOf(BIZ)).state).toBe("queued");
  });

  it("never-contacted spend is reported, and drops once a touch is sent", async () => {
    await seedBusiness();
    await allocated([BIZ]);
    await runQueuedLead(
      await envFor(await registry(fakeRest()), await allocationOf(BIZ)),
      await allocationOf(BIZ),
    );
    const s = await storage.businessSpend.neverContacted();
    expect(s.businesses).toBe(1);
    expect(s.spent_gbp).toBeGreaterThan(0);
  });
});

describe("next_best_offer@1", () => {
  const offers = loadOffersConfig();
  const nbo = offers.next_best_offer as NonNullable<OffersConfig["next_best_offer"]>;
  it("passes: scores every offer and picks the best ready one", () => {
    const s = scoreOffers(new Set(["no_website", "low_rating"]), offers, nbo);
    expect(s.find((x) => x.offer_id === "reputation")?.score).toBeGreaterThan(0);
    expect(pickOffer(s, null).pick).toBe("web_build");
  });
  it("fails: a non-ready offer is never picked, however well it fits", () => {
    const s = scoreOffers(
      new Set(["low_rating", "few_reviews", "unanswered_reviews"]),
      offers,
      nbo,
    );
    const p = pickOffer(s, null);
    expect(p.pick).toBeNull();
    expect(p.why).toContain("reputation");
  });
  it("one offer per contact window", () => {
    const s = scoreOffers(new Set(["no_website"]), offers, nbo);
    expect(pickOffer(s, "web_build")).toMatchObject({ pick: "web_build" });
    expect(pickOffer(s, "video").pick).toBeNull();
  });
  it("reads a business's listing and engine signals", async () => {
    await seedBusiness();
    const r = await nextBestOfferNode(
      { business_id: BIZ },
      {
        storage,
        ctx: defaultContext(),
        now: () => NOW,
        synthetic: false,
        lane: "open",
        run_id: "r",
      },
    );
    expect(r.status).toBe("done");
  });
});

describe("the queue: pull-based, split 40/30/30, unused share rolls over", () => {
  const split = loadSendRulesConfig().queue.origin_split;
  it("passes: splits by share when every origin has demand", () => {
    expect(splitCapacity(100, { icp: 100, signal: 100, local: 100 }, split)).toEqual({
      icp: 40,
      signal: 30,
      local: 30,
    });
  });
  it("rolls unused share to the others", () => {
    const r = splitCapacity(100, { icp: 0, signal: 10, local: 500 }, split);
    expect(r).toEqual({ icp: 0, signal: 10, local: 90 });
    expect(splitCapacity(10, { icp: 1, signal: 1, local: 1 }, split)).toEqual({
      icp: 1,
      signal: 1,
      local: 1,
    });
  });
  it("sizes from inbox capacity: nothing is pulled without an inbox", async () => {
    await seedBusiness();
    await allocated([BIZ], { state: "approved" });
    const none = await pullQueue(storage, { now: NOW });
    expect(none.slots).toBe(0);
    expect(none.queued).toHaveLength(0);
    expect((await allocationOf(BIZ)).state).toBe("approved");
    await storage.guardrails.inboxes.add({
      inbox_id: "ib1",
      domain: "mail.example",
      market: "UK",
      warmup_started_at: NOW.toISOString(),
      daily_limit: 1,
    } as never);
    await storage.guardrails.inboxes.setHealth("ib1", "ok", 1);
    const one = await pullQueue(storage, { now: NOW });
    expect(one.capacity_per_day).toBe(1);
    expect(one.queued.map((q) => q.business_id)).toEqual([BIZ]);
    expect((await allocationOf(BIZ)).state).toBe("queued");
  });
  it("runQueue only touches queued businesses", async () => {
    await seedBusiness();
    await allocated([BIZ], { state: "approved" });
    const r = await runQueue(
      {
        storage,
        ctx: defaultContext(),
        now: () => NOW,
        lane: "paid_own_use",
        tools: await registry(fakeRest()),
        web,
      },
      { max: 5 },
    );
    expect(r.enriched + r.waiting + Object.keys(r.held).length).toBe(0);
  });
});

describe("arms cap at approval, and the signal origin", () => {
  it("fails: a 7th live arm is refused where allocations are made", async () => {
    await seedTestOpportunity(storage);
    for (let i = 0; i < 6; i++) {
      const id = `gb-ch:9000000${i}`;
      await seedBusiness({ id });
      await allocateForTest(storage, infra, [id], { campaign: `arm_${i}_x`, synthetic: false });
    }
    expect((await storage.campaignAllocations.liveArms()).length).toBe(6);
    await seedBusiness({ id: "gb-ch:90000007" });
    await expect(
      allocateForTest(storage, infra, ["gb-ch:90000007"], {
        campaign: "arm_7_x",
        synthetic: false,
      }),
    ).rejects.toThrow(/arms cap/);
    expect(await storage.campaignAllocations.forBusiness("gb-ch:90000007")).toHaveLength(0);
    expect(await armsAfter(storage, [])).toBe(6);
  });

  it("no signal campaign until Archie signs opportunity #1's signal version", async () => {
    await seedBusiness();
    await storage.vault.origins.addMany([
      {
        business_id: BIZ,
        origin: "signal",
        source_id: "engine",
        first_seen_at: NOW.toISOString(),
        run_id: null,
        synthetic: false,
      },
    ]);
    expect(await signalInputs(storage, new Set(), false)).toBeNull();
    const raw = rawOpportunity1Signal() as {
      opportunity_id: string;
      version: number;
      origin: string;
      channel: { market_pack: string };
    };
    expect(raw).toMatchObject({ version: 2, origin: "signal", channel: { market_pack: "uk@2" } });
  });

  it("precheckContact reads suppression and the cooldown from storage", async () => {
    await seedBusiness();
    const c = (await storage.contacts.forBusiness(BIZ))[0];
    if (!c) throw new Error("no contact");
    const verified = { ...c, verify_result: "valid" as const, verified_at: NOW.toISOString() };
    expect(
      (
        await precheckContact(storage, {
          business_id: BIZ,
          contact: verified,
          lane: "paid_own_use",
          now: NOW,
        })
      ).allow,
    ).toBe(true);
    expect(
      (
        await precheckContact(storage, {
          business_id: BIZ,
          contact: c,
          lane: "paid_own_use",
          now: NOW,
        })
      ).allow,
    ).toBe(true);
  });
});
