import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
  type InfraConfig,
  type IntegrationsConfig,
  loadDecisionsConfig,
  loadInfraConfig,
  loadIntegrationsConfig,
  loadMappingConfig,
  loadMapsCategories,
  loadOffersConfig,
  loadOriginsConfig,
  loadSendRulesConfig,
  rawConfig,
  type SendRulesConfig,
} from "@ae/config";
import { type Claim, cellIdFor } from "@ae/contracts";
import {
  BudgetBook,
  checkSend,
  clearSchemaCache,
  controlledDomains,
  decide,
  insertTaskWithTicket,
  KeyRing,
  LocalBudgetPort,
  MapKv,
  pinHash,
  publishedAddress,
  registerIntegrationTools,
  registerLetterTools,
  registerOutreachTools,
  setKillSwitch,
  ToolRegistry,
} from "@ae/infra";
import {
  FakeEmailSender,
  FakeKeyStore,
  FakeMcpToolClient,
  FakeModel,
  FakeRestToolClient,
  type WebFetcher,
} from "@ae/ports";
import type { Storage } from "@ae/storage";
import { openSqliteStorage } from "@ae/storage/sqlite";
import {
  defaultContext,
  ingestClaims,
  normaliseName,
  SourceRegistry,
  stableUuid,
} from "@ae/verification";
import { beforeAll, describe, expect, it } from "vitest";
import { crmDetail, HELD_TYPE, missionFor, openHeldCards, tracks } from "../cockpit.ts";
import { complyNode } from "../comply.ts";
import { fakeGeminiHandlers, NODE_FAKE_HANDLERS } from "../fakes.ts";
import { complyInputFor } from "../graph-bindings.ts";
import { handleReplyNode } from "../handle-reply.ts";
import { icpResearchNode } from "../icp-research.ts";
import { mapCellNode, mapCellTask } from "../map-cell.ts";
import { cellDefinitions, importRegistryCounts } from "../market-map.ts";
import { localScrapeList } from "../origins.ts";
import { prepareOutboundTouch } from "../outbound-send.ts";
import { planGenerate } from "../plan-generate.ts";
import { leadTask, pullQueue, runQueuedLead } from "../queue.ts";
import { sendNode } from "../send.ts";

/**
 * Outbound Phase 7 (PLAN-outbound.md §11 Phase 7) with decisions D10/D11 (Archie, 2026-12-07): ONE seeded
 * run on fakes, end to end:
 *
 *   URL → ICP research → the ICP's cell goes to the top of the scrape list → map the cells →
 *   plan → Archie approves (decide) → pull queue → enrich → send / letter (dry run) → CRM + Missions.
 *
 * The fixture, counted by hand:
 * - UK: we hold 3 active Bolton plumbing companies (SIC 43220, LAD E08000001): ALPHA HEATING LIMITED
 *   (BL1 1AA), BETA BOILERS LIMITED (BL2 2BB) and GAMMA GAS LIMITED (BL1 1AA). So the cell's registry
 *   count (TAM) is 3.
 * - The UK Maps file has 4 Bolton rows: Alpha Heating Ltd (info@alpha-heating.co.uk), Beta Boilers Ltd
 *   (info@beta-boilers.co.uk), Dave's Drains (gmail, no company match) and Gamma Gas Ltd (no email). None
 *   has a website, so all 4 fit web_build. Mapped = 4 members, 3 matched.
 * - D10: Alpha's and Beta's addresses are on a business-controlled domain (the address they publish on
 *   their own Maps listing). Gamma has no business-controlled email, and letters are on for web_build, so
 *   it's eligible for a LETTER. Dave's Drains is free-mail and unmatched in the UK: never eligible, never
 *   allocated, never touched. The UK campaign is Alpha, Beta, Gamma (1 letter).
 * - US (Tampa Bay, D7): two Hillsborough County plumbers, neither with a website. Joe's Plumbing
 *   publishes joesplumbing@gmail.com on its own listing (D10: basis business_published_address). Bayshore
 *   Plumbing publishes office@bayshoreplumbing.com, so bayshoreplumbing.com is business-controlled: known
 *   bias #50's fix (2026-12-07) searches that domain for the campaign's primary title (Owner), finds
 *   Maria Lopez, and the people finder returns maria@bayshoreplumbing.com (verified, confidence 0.95).
 *   The US campaign is Joe's and Bayshore.
 * - NeverBounce says Alpha's, Joe's and Maria's addresses are valid and Beta's is a catch-all: Alpha, Joe's
 *   and Bayshore are enriched, Beta is held (one batched card). Gamma gets a letter prepared (a dry run: Archie's print batch
 *   is the only way out).
 * - Sends are dry runs (kill switch on): Alpha's, Joe's and Maria's emails go through every check and are
 *   recorded as dry runs (Maria's under D12: us.named_contact). Nothing is really sent, nobody replies, nobody pays.
 */

const FIX = join(import.meta.dirname, "../../../ports/fixtures");
const fx = (p: string) => JSON.parse(readFileSync(join(FIX, p), "utf8")) as { body: unknown };
const catalog = (id: string) =>
  (JSON.parse(readFileSync(join(FIX, `treg/catalog-${id}.json`), "utf8")) as { input: unknown })
    .input;
const infra = loadInfraConfig();
const mapping = loadMappingConfig();
const categories = loadMapsCategories();
const offers = loadOffersConfig();
const BOLTON = cellIdFor("UK", "E08000001", "Plumber");
const NOW = new Date("2026-12-06T09:00:00Z");
const URL = "https://offer.example.com/websites";
const ANSWER = {
  offer: {
    summary: { text: "Websites for trades", evidence: ["We build websites for local trades"] },
    proof: [],
    pricing: [],
  },
  icps: [
    {
      name: "Plumbers in Bolton",
      market: "UK",
      region: "Bolton",
      sic_codes: ["43220"],
      naics_codes: [],
      size_band: "micro",
      pain: "no website",
      buying_trigger: "busy season",
      evidence: ["Plumbers and heating engineers"],
      local: { maps_categories: ["Plumber"], cities: ["Bolton"] },
    },
  ],
};
const OFFER_PAGE = `<html><body><h1>We build websites for local trades</h1><p>Plumbers and heating engineers.</p>
<script type="application/x-fake-answer">${JSON.stringify(ANSWER)}</script></body></html>`;
const HEADER =
  "query,name,phone,email,website,domain,address,city,state,zip_code,rating,review_count,categories,business_status,claimed,working_hours,google_maps_url";
const row = (name: string, email: string, pc: string, rating: number, n: number, cid: string) =>
  `Plumber,${name},,${email},,,"1 Street, Bolton ${pc}",Bolton,England,${pc},${rating},${n},Plumber,Open,Yes,,https://maps.google.com/?cid=${cid}`;
const CSV = `${HEADER}\n${[
  row("Alpha Heating Ltd", "info@alpha-heating.co.uk", "BL1 1AA", 4.6, 41, "2000000000000000001"),
  row("Beta Boilers Ltd", "info@beta-boilers.co.uk", "BL2 2BB", 4.4, 30, "2000000000000000002"),
  row("Dave's Drains", "davesdrains@gmail.com", "BL2 2BB", 3.9, 7, "2000000000000000003"),
  row("Gamma Gas Ltd", "", "BL1 1AA", 4.2, 12, "2000000000000000004"),
].join("\n")}\n`;
const US_CSV = `${HEADER}
Plumber,Joe's Plumbing,,joesplumbing@gmail.com,,,"100 Main St, Tampa, FL 33602",Tampa,FL,33602,4.8,55,Plumber,Open,Yes,,https://maps.google.com/?cid=3000000000000000001
Plumber,Bayshore Plumbing,,office@bayshoreplumbing.com,,,"200 Bay St, Tampa, FL 33602",Tampa,FL,33602,4.5,20,Plumber,Open,Yes,,https://maps.google.com/?cid=3000000000000000002
`;
const BAYSHORE_DOMAIN = "bayshoreplumbing.com";
const MARIA = `maria@${BAYSHORE_DOMAIN}`;
const POSTCODES: Record<string, string> = { "BL1 1AA": "E08000001", "BL2 2BB": "E08000001" };
const ALPHA = "gb-ch:11111111";
const BETA = "gb-ch:22222222";
const GAMMA = "gb-ch:33333333";
const TAMPA = cellIdFor("US", "12057", "Plumber");
/** D10: letters are on for web_build (send-rules.json ships with them off; this run turns them on). */
const RULES: SendRulesConfig = {
  ...loadSendRulesConfig(),
  letters: { allowed: true, offers: ["web_build"] },
};

let storage: Storage;
let integrations: IntegrationsConfig;
let sources: SourceRegistry;

async function pinnedConfig(): Promise<IntegrationsConfig> {
  const raw = structuredClone(rawConfig.integrations) as IntegrationsConfig;
  for (const sv of raw.servers.filter((x) => x.server.startsWith("treg_")))
    for (const t of sv.tools) t.schema_sha256 = await pinHash(catalog(t.remote_tool));
  return loadIntegrationsConfig(raw);
}

/** treg Maps + people finder + NeverBounce on recorded fixtures; NeverBounce answers `verify`. */
function fakeRest(verify: "valid" | "catchall") {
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
        result: fx("treg/job-status-completed.json").body,
      },
      "mapsdata.web.scrape.job.results": {
        inputSchema: catalog("mapsdata.web.scrape.job.results"),
        result: fx("treg/job-results.json").body,
      },
    },
    treg_people: {
      // Bias #50: the domain search lists Bayshore's owner; any other domain or title is a miss.
      "treg.people.search": {
        inputSchema: catalog("treg.people.search"),
        result: ({ body }: { body: Record<string, unknown> | null }) =>
          body?.company_domain === BAYSHORE_DOMAIN && body?.title === "Owner"
            ? fx("treg/people-search-hit.json").body
            : fx("treg/people-search-miss.json").body,
        cost_usd: 0.003,
      },
      "treg.people.email.find": {
        inputSchema: catalog("treg.people.email.find"),
        result: ({ body }: { body: Record<string, unknown> | null }) =>
          body?.domain === BAYSHORE_DOMAIN && body?.full_name === "Maria Lopez"
            ? {
                output: { email: MARIA, confidence: 0.95, verified: true },
                raw: { score: 95 },
                _treg: { served_by: "tomba", domain_match: true },
              }
            : fx("treg/people-miss.json").body,
        cost_usd: 0.00095,
      },
    },
    neverbounce: {
      "single/check": {
        inputSchema: null,
        result: fx(
          verify === "valid"
            ? "neverbounce/single-check-valid.json"
            : "neverbounce/single-check-catchall.json",
        ).body,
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
  registerIntegrationTools(tools, {
    storage,
    mcp: new FakeMcpToolClient(),
    rest,
    sources,
    config: integrations,
  });
  // D10: a letter is prepared (rendered, never posted) through the same registry and gate.
  registerLetterTools(tools, { storage, cfg: infra, now: () => NOW });
  return tools;
}

const NO_SITE: WebFetcher = {
  fetch: async (url: string) => ({ url, status: 404, body: "", fetched_at: NOW.toISOString() }),
} as WebFetcher;

async function seedCompanies() {
  const run = (await storage.runs.start({ kind: "e2e-seed" })).run_id;
  await storage.entities.upsertMany(
    [
      ["11111111", "ALPHA HEATING LIMITED", "BL1 1AA"],
      ["22222222", "BETA BOILERS LIMITED", "BL2 2BB"],
      ["33333333", "GAMMA GAS LIMITED", "BL1 1AA"],
    ].map(([id, name, pc]) => ({
      entity_id: id as string,
      name: name as string,
      name_normalised: normaliseName(name as string),
      postcode: pc as string,
      lad_code: "E08000001",
      company_status: "active",
      accounts_category: null,
      sic_codes: ["43220"],
      charges_count: null,
      incorporation_date: null,
    })),
    run,
  );
  // Gamma's registered office, from Companies House (tier 1, open): where its letter goes.
  const at = NOW.toISOString();
  const value = { address_line_1: "3 Gas Street", locality: "Bolton", postal_code: "BL1 1AA" };
  const claim: Claim = {
    claim_id: await stableUuid(["companies_house", "33333333", "registered_office_address"]),
    entity_id: "33333333",
    raw_entity_ref: { source_id: "33333333", name: "GAMMA GAS LIMITED" },
    field: "registered_office_address",
    value,
    source: "companies_house",
    source_tier: 1,
    lane: "open",
    method: "api",
    evidence: { kind: "record", ref: "e2e" },
    observed_at: at,
    published_at: at,
    fetched_at: at,
    run_id: run,
  };
  await ingestClaims(storage, defaultContext(), { run_id: run, fetched_at: at }, [claim]);
}

const results: Record<string, unknown> = {};

describe("outbound end to end on fakes: URL → map → plan → approve → enrich → send → CRM", () => {
  beforeAll(async () => {
    storage = await openSqliteStorage(":memory:");
    integrations = await pinnedConfig();
    sources = new SourceRegistry({ storage, fetchers: {} });
    await sources.sync();
    for (const s of ["treg_local_business", "treg_people", "neverbounce"])
      await sources.connect(s, "outbound phase 7 e2e");
    await storage.cells.define(cellDefinitions(mapping, categories));
    await seedCompanies();
    await importRegistryCounts(storage, { ukAsOf: "2026-12-06" });
    await setKillSwitch(storage, "global", false, "e2e: mapping and enrichment on fakes");
    await storage.guardrails.inboxes.add({
      inbox_id: "ib_e2e",
      domain: "mail-e2e.example",
      market: "UK",
      warmup_started_at: "2026-09-01T00:00:00.000Z",
      daily_limit: 20,
    } as never);
    await storage.guardrails.inboxes.setHealth("ib_e2e", "ok", 20);
    await storage.guardrails.inboxes.add({
      inbox_id: "ib_e2e_us",
      domain: "mail-e2e-us.example",
      market: "US",
      warmup_started_at: "2026-09-01T00:00:00.000Z",
      daily_limit: 20,
    } as never);
    await storage.guardrails.inboxes.setHealth("ib_e2e_us", "ok", 20);
  });

  it("1. URL: offer research finds the ICP, and its cell goes on the scrape list", async () => {
    const gemini = new FakeModel(fakeGeminiHandlers({ pages: new Map([[URL, OFFER_PAGE]]) }));
    const r = await icpResearchNode(
      { url: URL },
      {
        storage,
        ctx: defaultContext(),
        now: () => NOW,
        synthetic: false,
        lane: "paid_own_use",
        run_id: "e2e-research",
        web: {
          fetch: async (u: string) => ({
            url: u,
            status: 200,
            body: OFFER_PAGE,
            fetched_at: NOW.toISOString(),
          }),
        } as WebFetcher,
        gemini,
      },
    );
    expect(r.status).toBe("done");
    // Bolton plumbers is also on Archie's Phase 8 standing list (2026-12-07), whose boost outranks an
    // ICP's; without the standing list, the researched ICP is what puts the cell on the scrape list.
    const oc = loadOriginsConfig();
    const noStanding = { ...oc, local_lists: { ...oc.local_lists, standing: [] } };
    const list = await localScrapeList(storage, { now: NOW, cfg: noStanding });
    expect(list.find((e) => e.cell_id === BOLTON)?.reason).toBe("icp");
    const withStanding = await localScrapeList(storage, { now: NOW });
    expect(withStanding.find((e) => e.cell_id === BOLTON)?.reason).toBe("standing");
  });

  it("2. map: the Bolton plumber cell (4 members, 3 matched companies) and the Tampa plumber cell (2)", async () => {
    const map = async (cell: string, csv: string) => {
      const tools = await registry(fakeRest("valid"));
      const task = await mapCellTask(storage, cell, mapping, NOW, false);
      return mapCellNode(
        { cell_id: cell },
        {
          storage,
          now: () => NOW,
          synthetic: false,
          run_id: task.task_id,
          tools,
          task,
          download: async () => csv,
          ladForPostcode: async (pc: string) => POSTCODES[pc] ?? null,
          sleep: async () => {},
          mapping,
          categories,
          offers,
        },
      );
    };
    expect((await map(BOLTON, CSV)).status).toBe("done");
    const members = await storage.cellMembers.forCell(BOLTON);
    expect(members).toHaveLength(4);
    expect(
      members
        .filter((m) => m.registry_match)
        .map((m) => m.business_id)
        .sort(),
    ).toEqual([ALPHA, BETA, GAMMA]);
    const cell = await storage.cells.get(BOLTON);
    expect(cell?.registry_count).toBe(3);
    expect(cell?.treg_rows).toBe(4);
    results.mapping_cost = cell?.cost_gbp;
    // The Companies House profile (held from the Phase 1 ingest) says all three are private limited companies.
    for (const id of [ALPHA, BETA, GAMMA]) {
      const b = await storage.vault.businesses.get(id);
      if (!b) throw new Error(`${id} wasn't stored by the mapper`);
      await storage.vault.businesses.putMany([{ ...b, company_type: "ltd" }]);
    }
    // Dave's Drains (UK, unmatched, gmail): its address is never stored (D2; UK free-mail never kept).
    const dave = members.find((m) => !m.registry_match);
    expect(dave).toMatchObject({ free_mail: true, has_email: true });
    results.dave = dave?.business_id;
    expect(await storage.contacts.forBusiness(dave?.business_id as string)).toEqual([]);

    // Tampa Bay (D7): the US file keeps the free-mail address the business itself publishes (D10).
    expect((await map(TAMPA, US_CSV)).status).toBe("done");
    const us = await storage.cellMembers.forCell(TAMPA);
    expect(us).toHaveLength(2);
    const byEmail = async (email: string) => {
      for (const m of us)
        if ((await storage.contacts.forBusiness(m.business_id)).some((c) => c.email === email))
          return m.business_id;
      throw new Error(`no member publishes ${email}`);
    };
    const joe = await byEmail("joesplumbing@gmail.com");
    results.joe = joe;
    results.bayshore = await byEmail(`office@${BAYSHORE_DOMAIN}`);
    expect(
      (await storage.contacts.forBusiness(joe)).map((c) => [c.email, c.kind, c.source_id]),
    ).toEqual([["joesplumbing@gmail.com", "role_address", "treg_local_business"]]);
    // Bayshore's listing address puts its own domain on the business-controlled list (D10).
    expect(
      (await controlledDomains(storage, results.bayshore as string)).map((d) => d.domain),
    ).toContain(BAYSHORE_DOMAIN);
  });

  it("3. plan → approve: UK Alpha, Beta, Gamma (1 letter) and US Joe's and Bayshore, allocated only by Archie's answer; Dave's never", async () => {
    const plan = await planGenerate(storage, { now: NOW, sendRules: RULES });
    const uk = plan.campaigns.find((c) => c.origin === "local" && c.market === "UK");
    const us = plan.campaigns.find((c) => c.origin === "local" && c.market === "US");
    expect(uk?.business_ids.slice().sort()).toEqual([ALPHA, BETA, GAMMA]);
    expect(uk).toMatchObject({ letter_only: 1, letters_allowed: true });
    expect(us?.business_ids.slice().sort()).toEqual(
      [results.joe as string, results.bayshore as string].sort(),
    );
    expect(us?.letters_allowed).toBeUndefined();
    // Bias #50: the US campaign carries the titles contacts_find looks for (config default).
    expect(us?.title_targets).toEqual({ primary: "Owner", backup: "President" });
    expect(uk?.title_targets).toBeUndefined();
    expect(plan.campaigns.flatMap((c) => c.business_ids)).not.toContain(results.dave);
    expect((await storage.campaignAllocations.taken()).size).toBe(0);
    const deps = { storage, cfg: infra, dcfg: loadDecisionsConfig(), now: () => NOW };
    await decide(deps as never, plan.decision?.id as string, "approve", "archie");
    const opp = `opp_${uk?.campaign_id}`;
    const usOpp = `opp_${us?.campaign_id}`;
    expect((await storage.campaignAllocations.forOpportunity(opp)).map((a) => a.state)).toEqual([
      "approved",
      "approved",
      "approved",
    ]);
    expect((await storage.campaignAllocations.forOpportunity(usOpp)).map((a) => a.state)).toEqual([
      "approved",
      "approved",
    ]);
    expect(await storage.campaignAllocations.forBusiness(results.dave as string)).toEqual([]);
    results.opp = opp;
    results.usOpp = usOpp;
  });

  it("4. enrich: Alpha enriched (valid), Beta held (catch-all), Gamma lettered (dry run), Joe's and Bayshore enriched (valid)", async () => {
    const pulled = await pullQueue(storage, { now: NOW });
    expect(pulled.queued.map((q) => q.business_id).sort()).toEqual(
      [ALPHA, BETA, GAMMA, results.joe as string, results.bayshore as string].sort(),
    );
    for (const [id, opp, verify, want] of [
      [ALPHA, results.opp, "valid", "enriched"],
      [BETA, results.opp, "catchall", "held"],
      [GAMMA, results.opp, "valid", "letter"],
      [results.joe, results.usOpp, "valid", "enriched"],
      [results.bayshore, results.usOpp, "valid", "enriched"],
    ] as [string, string, "valid" | "catchall", string][]) {
      const a = (await storage.campaignAllocations.forBusiness(id)).find(
        (x) => x.opportunity_id === opp,
      );
      if (!a) throw new Error(`no allocation for ${id}`);
      const task = await leadTask(storage, a);
      const out = await runQueuedLead(
        {
          storage,
          ctx: defaultContext(),
          now: () => NOW,
          synthetic: false,
          lane: "paid_own_use",
          run_id: task.task_id,
          tools: await registry(fakeRest(verify)),
          task,
          web: NO_SITE,
        },
        a,
        { cfg: RULES },
      );
      expect(out, id).toMatchObject({ state: want });
      if (out.state === "letter") results.letterTask = out.task_id;
    }
    // Gamma's letter: rendered for its registered office, waiting for Archie's print batch. Nothing posted.
    const letter = await storage.letters.get(results.letterTask as string);
    expect(letter).toMatchObject({ entity_id: "33333333", company_name: "GAMMA GAS LIMITED" });
    expect(letter?.address).toContain("3 Gas Street");
    const g = (await storage.campaignAllocations.forBusiness(GAMMA))[0];
    expect(g?.state).toBe("enriched");
    // Bias #50: Bayshore's owner, found by title on its own domain, with provenance and the finder's verdict.
    const maria = (await storage.contacts.forBusiness(results.bayshore as string)).find(
      (c) => c.kind === "named_person",
    );
    expect(maria).toMatchObject({
      email: MARIA,
      name: "Maria Lopez",
      title: "Owner",
      source_id: "treg_people",
      tool_id: "people_email_find",
      provider: "tomba",
      confidence: 0.95,
      provider_verified: true,
      verify_result: "valid",
      market: "US",
    });
    // Joe's has no business-controlled domain (Gmail only): no people search was made for it.
    expect(
      (await storage.contacts.forBusiness(results.joe as string)).some(
        (c) => c.kind === "named_person",
      ),
    ).toBe(false);
  });

  /** One dry-run send through the real comply step and send_email, as the opportunity host does it. */
  async function sendDry(id: string, opp: string) {
    const a = (await storage.campaignAllocations.forBusiness(id)).find(
      (x) => x.opportunity_id === opp,
    );
    if (!a) throw new Error("no allocation");
    const p = await prepareOutboundTouch(storage, a, { now: NOW, cfg: RULES });
    if (!p.ok) throw new Error(p.reason);
    const cfg: InfraConfig = structuredClone(infra);
    cfg.sender.from_email = "hello@sender.example";
    cfg.sender.legal.company_number = "12345678";
    cfg.sender.legal.registered_office = "1 Test Street, Manchester";
    const draft = {
      subject: "A free demo homepage",
      // No opt-out line of its own: only the standard footer (reply 'stop') satisfies uk.opt_out v2
      // and us.opt_out v2 (Archie, 2026-12-07).
      body: "This is a commercial message from EJTECH. I've made a free demo homepage for you.",
      claims: [],
    };
    const env = {
      storage,
      ctx: defaultContext(),
      now: () => NOW,
      synthetic: false,
      lane: "open" as const,
      run_id: `e2e-send-${id}`,
    };
    const contact = (await storage.contacts.forBusiness(id)).find(
      (c) => c.contact_id === p.input.touch.contact_id,
    );
    const c = await complyNode(
      complyInputFor(
        { cfg, now: () => NOW, dryRun: true },
        {
          draft,
          touch: p.input.touch,
          recipient: {
            email: p.input.recipient,
            recipient_type: p.input.touch.market === "UK" ? "corporate" : "unknown",
            company_type: p.input.send_args.company_type,
            ch_matched: id.startsWith("gb-ch:"),
            company_domain: p.input.send_args.company_domain,
            contact_source: {
              source_id: p.input.send_args.contact_source,
              // As the opportunity host sets it: treg is a registered source (opportunity-host.ts).
              registered: true,
              harvested: false,
            },
            kind: p.input.touch.contact_kind ?? "role_address",
            email_verified: contact?.verify_result ?? null,
            // As the opportunity host sets it (opportunity-host.ts): a named contact's provenance.
            named:
              p.input.touch.contact_kind === "named_person" && contact
                ? {
                    source_id: contact.source_id,
                    tool_id: contact.tool_id ?? "",
                    fetched_at: contact.fetched_at,
                    lia_ref: p.input.touch.lia_ref ?? "",
                    notice_status: null,
                    provider: contact.provider ?? null,
                    confidence: contact.confidence,
                    provider_verified: contact.provider_verified ?? null,
                  }
                : null,
            // D10, as the opportunity host reads them from storage.
            controlled_domains: await controlledDomains(storage, id),
            published_by_business:
              (await publishedAddress(storage, id, p.input.recipient)) !== null,
          },
        },
      ),
      env,
    );
    expect(c, id).toMatchObject({ status: "done", output: { allow: true } });
    const tools = new ToolRegistry(storage, cfg);
    const store = new FakeKeyStore();
    await store.put("SMARTLEAD_API_KEY", "smartlead-e2e-key-0123456789");
    tools.keys = new KeyRing(store, storage);
    const email = new FakeEmailSender();
    registerOutreachTools(tools, { storage, cfg, email, sendRules: RULES });
    // As in production (graph-bindings send@1): the send runs under the campaign's outreach task, whose
    // agent (campaign_manager) may send. The enrichment task's agent may not (core build Phase 2).
    const task = await insertTaskWithTicket(storage, {
      task_id: crypto.randomUUID(),
      idempotency_key: `e2e-send:${opp}:${id}`,
      playbook: "sme_outreach",
      playbook_version: 1,
      revenue_path: "sme_outreach",
      source_ref: `opportunity:${opp}:touch:e2e:entity:${id}`,
      lane: "open",
      autonomy: "L0",
      status: "running",
      budget_gbp: 0.4,
      revenue_gbp: 0,
      cost_gbp: 0,
      priority: "outreach",
      synthetic: false,
    });
    const s = await sendNode(
      {
        touch: p.input.touch,
        recipient: p.input.recipient,
        send_args: {
          ...p.input.send_args,
          thread_id: `e2e-${id}`,
          attempt: 1,
          subject: draft.subject,
          body: draft.body,
        },
      },
      { ...env, tools, task },
    );
    return { p, c, s, email };
  }

  it("5. send (dry run): Alpha's email passes every check on a business-controlled domain (D10)", async () => {
    await setKillSwitch(storage, "global", true, "e2e: sends are dry runs");
    const { p, c, s, email } = await sendDry(ALPHA, results.opp as string);
    expect(p.input.touch).toMatchObject({
      origin: "local",
      offer_id: "web_build",
      compliance_pack: "uk@3",
      address_basis: "business_controlled_domain",
      domain_provenance: {
        domain: "alpha-heating.co.uk",
        source: "treg_local_business",
        field: "email",
        fetched_at: NOW.toISOString(),
      },
    });
    expect(c.status === "done" && c.output.basis).toBe("corporate_b2b");
    expect(s).toMatchObject({ status: "done", output: { sent: false, dry_run: true } });
    // The kill switch is on: the provider is only ever told it's a dry run.
    expect(email.sent.map((m) => [m.to, m.dryRun])).toEqual([["info@alpha-heating.co.uk", true]]);
    const touch = await storage.touches.get(p.input.touch.touch_id);
    expect(touch).toMatchObject({
      dry_run: true,
      origin: "local",
      address_basis: "business_controlled_domain",
    });
    const out = (await storage.outbox.forRecipient("info@alpha-heating.co.uk")).map(
      (m) => m.status,
    );
    expect(out).toEqual(["dry_run"]);
    results.alphaTouch = p.input.touch.touch_id;
  });

  it("5b. send (dry run): Joe's (US) published Gmail address passes CAN-SPAM, basis business_published_address", async () => {
    const joe = results.joe as string;
    const { p, c, s, email } = await sendDry(joe, results.usOpp as string);
    expect(p.input.touch).toMatchObject({
      market: "US",
      compliance_pack: "us@4",
      address_basis: "business_published_address",
      domain_provenance: { domain: "gmail.com", source: "treg_local_business", field: "email" },
    });
    expect(c.status === "done" && c.output.basis).toBe("business_published_address");
    expect(s).toMatchObject({ status: "done", output: { sent: false, dry_run: true } });
    expect(email.sent.map((m) => [m.to, m.dryRun])).toEqual([["joesplumbing@gmail.com", true]]);
    // The standard footer (reply 'stop') is the only opt-out wording, and us.opt_out v2 accepts it.
    expect(email.sent[0]?.body).toContain(infra.sender.opt_out_text);
    expect(email.sent[0]?.body).not.toMatch(/unsubscribe|reply stop/i);
  });

  it("5d. send (dry run): Bayshore's owner (US named contact on its own domain) passes us@4 under D12", async () => {
    const bay = results.bayshore as string;
    const { p, c, s, email } = await sendDry(bay, results.usOpp as string);
    expect(p.input.recipient).toBe(MARIA);
    expect(p.input.touch).toMatchObject({
      market: "US",
      compliance_pack: "us@4",
      contact_kind: "named_person",
      address_basis: "business_controlled_domain",
      domain_provenance: { domain: BAYSHORE_DOMAIN, source: "treg_local_business", field: "email" },
    });
    expect(c).toMatchObject({ status: "done", output: { allow: true, pack: "us@4" } });
    expect(s).toMatchObject({ status: "done", output: { sent: false, dry_run: true } });
    expect(email.sent.map((m) => [m.to, m.dryRun])).toEqual([[MARIA, true]]);
  });

  it("5c. Dave's Drains (UK, free-mail, unmatched): never approved, so never touched", async () => {
    const dave = results.dave as string;
    expect(await storage.campaignAllocations.forBusiness(dave)).toEqual([]);
    expect(await storage.contacts.forBusiness(dave)).toEqual([]);
    expect(await storage.outbox.forRecipient("davesdrains@gmail.com")).toEqual([]);
    expect(await storage.outboundReports.forBusiness(dave)).toEqual([]);
    expect(await storage.outboundCockpit.businessSpend(dave)).toEqual({ real_gbp: 0, calls: 0 });
    // And send_email itself refuses UK free-mail outright, whatever the caller says.
    expect(
      await checkSend(storage, infra, {
        thread_id: "t",
        attempt: 1,
        entity_id: dave,
        business_id: dave,
        market: "UK",
        recipients: ["davesdrains@gmail.com"],
        contact_source: "treg_local_business",
        company_type: "ltd",
        company_domain: null,
        subject: "s",
        body: "b",
      }),
    ).toMatch(/personal mail address/);
  });

  it("6. CRM + Missions: every number matches the hand count", async () => {
    const opp = results.opp as string;
    const m = await missionFor(storage, opp);
    if (!m) throw new Error("no mission");
    const counts = Object.fromEntries(m.funnel.map((f) => [f.step, f.count]));
    expect(counts).toEqual({
      tam: 3,
      mapped: 4,
      approved: 3,
      resolved: 3,
      // Alpha and Beta publish an address; Gamma has none (it gets a letter instead).
      contact_found: 2,
      valid: 1,
      // Alpha's dry-run email. Gamma's letter isn't an email: it waits for Archie's print batch.
      sent: 1,
      replied: 0,
      positive: 0,
      paid: 0,
    });
    // Alpha (email, dry run) and Gamma (letter prepared) are enriched; Beta (catch-all) is held.
    expect(m.states).toEqual({ enriched: 2, held: 1 });
    expect(m.origin).toBe("local");
    expect(m.offer_id).toBe("web_build");
    // The mapping step carries the cell's mapping cost.
    expect(m.funnel.find((f) => f.step === "mapped")?.cost_gbp).toBeCloseTo(
      results.mapping_cost as number,
      6,
    );

    const crm = await crmDetail(storage, ALPHA, { now: NOW });
    expect(crm.origins.first_found_by).toBe("local");
    expect(crm.cells).toEqual([{ cell_id: BOLTON, rating: 4.6, review_count: 41 }]);
    expect(crm.contacts.map((c) => [c.email, c.kind, c.verify_result])).toEqual([
      ["info@alpha-heating.co.uk", "role_address", "valid"],
    ]);
    expect(crm.offers.pick).toBe("web_build");
    expect(crm.campaigns).toEqual([
      { opportunity_id: opp, origin: "local", state: "enriched", cell_id: BOLTON },
    ]);
    // The CRM shows the dry-run email as the last touch (as the funnel counts it as sent); nothing earned.
    expect(crm.last_touch_at).toBe(NOW.toISOString());
    expect(crm.value.real_gbp).toBe(0);

    // The US mission: Joe's (its published address) and Bayshore (its owner, bias #50): two dry-run emails.
    const us = await missionFor(storage, results.usOpp as string);
    expect(us?.market).toBe("US");
    expect(
      Object.fromEntries(
        (us?.funnel ?? [])
          .filter((f) => ["approved", "contact_found", "valid", "sent"].includes(f.step))
          .map((f) => [f.step, f.count]),
      ),
    ).toEqual({ approved: 2, contact_found: 2, valid: 2, sent: 2 });

    // Tracks: no REAL send yet (a dry run isn't a send), so no reply rate and no margin. Allocated 5
    // (Alpha, Beta, Gamma, Joe's, Bayshore); sendable 4 (Alpha, Gamma's letter, Joe's and Bayshore
    // reached enriched).
    const t = await tracks(storage);
    const local = t.tracks.find((x) => x.origin === "local");
    expect(local).toMatchObject({ allocated: 5, sendable: 4, sends: 0, reply_rate: null });
    expect(t.split_mode).toBe("configured");
  });

  it("7. held items: one batched card for the campaign, answered only through decide", async () => {
    const opp = results.opp as string;
    const first = await openHeldCards(storage, { now: NOW });
    expect(first.opened).toEqual([`held:${opp}:2026-12-06`]);
    // A second tick the same day (or the next) opens nothing while the card is open.
    expect((await openHeldCards(storage, { now: NOW })).opened).toEqual([]);
    expect(
      (await openHeldCards(storage, { now: new Date(NOW.getTime() + 86_400_000) })).opened,
    ).toEqual([]);
    const card = await storage.decisions.openFor(HELD_TYPE, `held:${opp}:2026-12-06`);
    expect(card?.safe_default).toBe("keep");
    expect(card?.context).toMatchObject({ groups: { address: 1 }, business_ids: [BETA] });
    const deps = { storage, cfg: infra, dcfg: loadDecisionsConfig(), now: () => NOW };
    await decide(deps as never, card?.id as string, "release", "archie");
    const beta = (await storage.campaignAllocations.forBusiness(BETA)).find(
      (x) => x.opportunity_id === opp,
    );
    expect(beta?.state).toBe("released");
  });
});
