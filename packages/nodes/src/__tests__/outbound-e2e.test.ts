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
  rawConfig,
} from "@ae/config";
import { cellIdFor } from "@ae/contracts";
import {
  BudgetBook,
  clearSchemaCache,
  decide,
  KeyRing,
  LocalBudgetPort,
  MapKv,
  pinHash,
  registerIntegrationTools,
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
import { defaultContext, normaliseName, SourceRegistry } from "@ae/verification";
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
 * Outbound Phase 7 (PLAN-outbound.md §11 Phase 7): ONE seeded run on fakes, end to end:
 *
 *   URL → ICP research → the ICP's cell goes to the top of the scrape list → map that cell →
 *   plan → Archie approves (decide) → pull queue → enrich → send (dry run) → reply → CRM + Missions.
 *
 * The fixture, counted by hand:
 * - We hold 2 active Bolton plumbing companies (SIC 43220, LAD E08000001): ALPHA HEATING LIMITED (BL1 1AA)
 *   and BETA BOILERS LIMITED (BL2 2BB). So the cell's registry count (TAM) is 2.
 * - The Maps file has 3 Bolton rows: Alpha Heating Ltd (info@alpha-heating.co.uk), Beta Boilers Ltd
 *   (info@beta-boilers.co.uk), Dave's Drains (gmail). None has a website, so all 3 fit web_build.
 *   Mapped = 3 members. Dave's is free-mail, so 2 are eligible and the plan proposes 2.
 * - NeverBounce says Alpha's address is valid and Beta's is a catch-all: Alpha is enriched, Beta held.
 * - Alpha's email (a dry run, kill switch on) is refused by send_email today: see step 5 (an open
 *   decision for Archie). So nothing is sent, and there's no reply yet. Nobody pays.
 * So the funnel is: TAM 2 · mapped 3 · approved 2 · resolved 2 · contact found 2 · valid 1 · sent 0 ·
 * replied 0 · positive 0 · paid 0. One held card for Beta.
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
].join("\n")}\n`;
const POSTCODES: Record<string, string> = { "BL1 1AA": "E08000001", "BL2 2BB": "E08000001" };
const ALPHA = "gb-ch:11111111";
const BETA = "gb-ch:22222222";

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
      "treg.people.email.find": {
        inputSchema: catalog("treg.people.email.find"),
        result: fx("treg/people-hit.json").body,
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
    const list = await localScrapeList(storage, { now: NOW });
    expect(list.find((e) => e.cell_id === BOLTON)?.reason).toBe("icp");
  });

  it("2. map: the Bolton plumber cell is mapped from the Maps file (3 members, 2 matched companies)", async () => {
    const tools = await registry(fakeRest("valid"));
    const task = await mapCellTask(storage, BOLTON, mapping, NOW, false);
    const r = await mapCellNode(
      { cell_id: BOLTON },
      {
        storage,
        now: () => NOW,
        synthetic: false,
        run_id: task.task_id,
        tools,
        task,
        download: async () => CSV,
        ladForPostcode: async (pc: string) => POSTCODES[pc] ?? null,
        sleep: async () => {},
        mapping,
        categories,
        offers,
      },
    );
    expect(r.status).toBe("done");
    const members = await storage.cellMembers.forCell(BOLTON);
    expect(members).toHaveLength(3);
    expect(members.filter((m) => m.registry_match).map((m) => m.business_id)).toEqual([
      ALPHA,
      BETA,
    ]);
    const cell = await storage.cells.get(BOLTON);
    expect(cell?.registry_count).toBe(2);
    expect(cell?.treg_rows).toBe(3);
    results.mapping_cost = cell?.cost_gbp;
    // The Companies House profile (held from the Phase 1 ingest) says both are private limited companies.
    for (const id of [ALPHA, BETA]) {
      const b = await storage.vault.businesses.get(id);
      if (!b) throw new Error(`${id} wasn't stored by the mapper`);
      await storage.vault.businesses.putMany([{ ...b, company_type: "ltd" }]);
    }
  });

  it("3. plan → approve: one campaign of the 2 eligible companies, allocated only by Archie's answer", async () => {
    const plan = await planGenerate(storage, { now: NOW });
    const local = plan.campaigns.find((c) => c.origin === "local");
    expect(local?.business_ids.sort()).toEqual([ALPHA, BETA]);
    expect((await storage.campaignAllocations.taken()).size).toBe(0);
    const deps = { storage, cfg: infra, dcfg: loadDecisionsConfig(), now: () => NOW };
    await decide(deps as never, plan.decision?.id as string, "approve", "archie");
    const opp = `opp_${local?.campaign_id}`;
    expect((await storage.campaignAllocations.forOpportunity(opp)).map((a) => a.state)).toEqual([
      "approved",
      "approved",
    ]);
    results.opp = opp;
  });

  it("4. enrich: the pull queues both; Alpha is enriched (valid), Beta is held (catch-all)", async () => {
    const pulled = await pullQueue(storage, { now: NOW });
    expect(pulled.queued.map((q) => q.business_id).sort()).toEqual([ALPHA, BETA]);
    const opp = results.opp as string;
    for (const [id, verify] of [
      [ALPHA, "valid"],
      [BETA, "catchall"],
    ] as const) {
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
      );
      expect(out, id).toMatchObject({ state: id === ALPHA ? "enriched" : "held" });
    }
  });

  it("5. send (dry run): the touch carries origin, contact and offer, and send_email refuses it today (OPEN DECISION)", async () => {
    await setKillSwitch(storage, "global", true, "e2e: sends are dry runs");
    const opp = results.opp as string;
    const a = (await storage.campaignAllocations.forBusiness(ALPHA)).find(
      (x) => x.opportunity_id === opp,
    );
    if (!a) throw new Error("no allocation");
    const p = await prepareOutboundTouch(storage, a, { now: NOW });
    if (!p.ok) throw new Error(p.reason);
    expect(p.input.touch).toMatchObject({ origin: "local", offer_id: "web_build" });
    const cfg: InfraConfig = structuredClone(infra);
    cfg.sender.from_email = "hello@sender.example";
    cfg.sender.legal.company_number = "12345678";
    cfg.sender.legal.registered_office = "1 Test Street, Manchester";
    const draft = { subject: "A website for Alpha Heating", body: "Hello", claims: [] };
    const env = {
      storage,
      ctx: defaultContext(),
      now: () => NOW,
      synthetic: false,
      lane: "open" as const,
      run_id: "e2e-send",
    };
    const c = await complyNode(
      complyInputFor(
        { cfg, now: () => NOW, dryRun: true },
        {
          draft,
          touch: p.input.touch,
          recipient: {
            email: p.input.recipient,
            recipient_type: "corporate",
            company_type: p.input.send_args.company_type,
            ch_matched: true,
            company_domain: p.input.send_args.company_domain,
            contact_source: {
              source_id: p.input.send_args.contact_source,
              // As the opportunity host sets it: treg is a registered source (opportunity-host.ts).
              registered: true,
              harvested: false,
            },
            kind: "role_address",
            email_verified: "valid",
          },
        },
      ),
      env,
    );
    expect(c).toMatchObject({ status: "done", output: { allow: true } });
    const tools = new ToolRegistry(storage, cfg);
    const store = new FakeKeyStore();
    await store.put("SMARTLEAD_API_KEY", "smartlead-e2e-key-0123456789");
    tools.keys = new KeyRing(store, storage);
    const email = new FakeEmailSender();
    registerOutreachTools(tools, { storage, cfg, email });
    const task = await leadTask(storage, a);
    const s = await sendNode(
      {
        touch: p.input.touch,
        recipient: p.input.recipient,
        send_args: {
          ...p.input.send_args,
          thread_id: "e2e",
          attempt: 1,
          subject: draft.subject,
          body: draft.body,
        },
      },
      { ...env, tools, task },
    );
    // FOUND BY THIS TEST, waiting for Archie (docs/gates/outbound-phase-7.md, open questions):
    // send_email's guardrail (packages/infra/src/outreach.ts checkSend) has no contact policy for
    // addresses from the Maps listing (treg_local_business), and only sends to a role address on the
    // business's own WEBSITE domain, which web_build's targets (no website) don't have. Until Archie
    // decides, the send is refused and recorded as blocked: nothing goes out, not even a dry run.
    expect(s).toMatchObject({ status: "failed", failure: "blocked" });
    expect(s.status === "failed" && s.detail).toMatch(
      /no contact policy for source treg_local_business/,
    );
    expect(email.sent).toHaveLength(0);
    const touch = await storage.touches.get(p.input.touch.touch_id);
    expect(touch).toMatchObject({ status: "blocked", sent_at: null, origin: "local" });
  });

  it("6. CRM + Missions: every number matches the hand count", async () => {
    const opp = results.opp as string;
    const m = await missionFor(storage, opp);
    if (!m) throw new Error("no mission");
    const counts = Object.fromEntries(m.funnel.map((f) => [f.step, f.count]));
    expect(counts).toEqual({
      tam: 2,
      mapped: 3,
      approved: 2,
      resolved: 2,
      contact_found: 2,
      valid: 1,
      // 0 until the send decision: the refused send is recorded as blocked, never sent (step 5).
      sent: 0,
      replied: 0,
      positive: 0,
      paid: 0,
    });
    expect(m.states).toEqual({ enriched: 1, held: 1 });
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
    expect(crm.last_touch_at).toBeNull();
    expect(crm.value.real_gbp).toBe(0);

    // Tracks: no REAL send yet (a dry run isn't a send), so no reply rate and no margin.
    const t = await tracks(storage);
    const local = t.tracks.find((x) => x.origin === "local");
    expect(local).toMatchObject({ allocated: 2, sendable: 1, sends: 0, reply_rate: null });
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
