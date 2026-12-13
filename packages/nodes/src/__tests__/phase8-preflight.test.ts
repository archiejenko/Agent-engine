import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
  type IntegrationsConfig,
  loadDecisionsConfig,
  loadInfraConfig,
  loadIntegrationsConfig,
  loadMappingConfig,
  loadMapsCategories,
  loadOriginsConfig,
  type MappingConfig,
  rawConfig,
} from "@ae/config";
import { cellIdFor } from "@ae/contracts";
import {
  BudgetBook,
  clearSchemaCache,
  type DecisionDeps,
  decide,
  endPhase,
  K,
  KeyRing,
  LocalBudgetPort,
  MapKv,
  pinHash,
  playbookDailyCap,
  registerIntegrationTools,
  setKillSwitch,
  setSpendTier,
  spendTier,
  ToolRegistry,
} from "@ae/infra";
import { FakeKeyStore, FakeMcpToolClient, FakeRestToolClient } from "@ae/ports";
import { PLACEMENT, type Storage } from "@ae/storage";
import { FIRST_LOAD_LOCK, lockSql, unlockSql } from "@ae/storage/first-load";
import { openSqliteStorage } from "@ae/storage/sqlite";
import { normaliseName, SourceRegistry } from "@ae/verification";
import { beforeEach, describe, expect, it } from "vitest";
import { MARKET_MAP_PLAYBOOK, mapCellNode, mapCellTask, runMarketMap } from "../map-cell.ts";
import { cellDefinitions } from "../market-map.ts";
import {
  CANCELLED_AT_PHASE8_END,
  endPhase8,
  openPhase8TierCard,
  PHASE8,
  phase8Preflight,
  standingCells,
} from "../phase8.ts";

/**
 * Outbound Phase 8 preflight (Archie's approval with changes, 2026-12-07):
 * A. 33 standing cells, £49.50; UK cells wait for Companies House data in their borough; US may run first.
 * B. market_map's daily cap to S2 (£20, Archie 2026-12-13) for Phase 8 only, back to S0 (£5) when it ends; £20 global unchanged.
 * Everything here runs on fakes: no network, no key value, no model.
 */

const FIX = join(import.meta.dirname, "../../../ports/fixtures");
const fx = (p: string) => JSON.parse(readFileSync(join(FIX, p), "utf8")) as { body: unknown };
const catalog = (id: string) =>
  (JSON.parse(readFileSync(join(FIX, `treg/catalog-${id}.json`), "utf8")) as { input: unknown })
    .input;
const CSV = readFileSync(join(FIX, "treg/scrape-sample.csv"), "utf8");
const infra = loadInfraConfig();
const mapping = loadMappingConfig();
const categories = loadMapsCategories();
const origins = loadOriginsConfig();
const NOW = new Date("2026-12-07T10:00:00Z");
const MANCHESTER = "E08000003";

let storage: Storage;
let sources: SourceRegistry;
let pinned: IntegrationsConfig;

async function pinnedConfig(): Promise<IntegrationsConfig> {
  const raw = structuredClone(rawConfig.integrations) as IntegrationsConfig;
  for (const sv of raw.servers.filter((x) => x.server.startsWith("treg_")))
    for (const t of sv.tools) t.schema_sha256 = await pinHash(catalog(t.remote_tool));
  return loadIntegrationsConfig(raw);
}

/** Archie's setup list, done: key saved, source connected, tools pinned, switches as the card says. */
async function setupDone() {
  await storage.keyRegistry.put("TREG_API_TOKEN", {
    status: "set",
    last_error: null,
    used_by: [],
    updated_by: "archie",
  });
  await sources.connect("treg_local_business", "phase 8");
  await setKillSwitch(storage, "global", false, "archie");
  for (const pb of mapping.phase8?.stopped_playbooks ?? [])
    await setKillSwitch(storage, { playbook: pb }, true, "archie");
}

async function seedCompany(lad: string, id = "12345678") {
  const run = (await storage.runs.start({ kind: "test-seed" })).run_id;
  await storage.entities.upsertMany(
    [
      {
        entity_id: id,
        name: "EXAMPLE PLUMBING LIMITED",
        name_normalised: normaliseName("EXAMPLE PLUMBING LIMITED"),
        postcode: "M1 1AA",
        lad_code: lad,
        company_status: "active",
        accounts_category: null,
        sic_codes: ["43220"],
        charges_count: null,
        incorporation_date: null,
      },
    ],
    run,
  );
}

const pre = (o: { mapping?: MappingConfig; integrations?: IntegrationsConfig } = {}) =>
  phase8Preflight({
    storage,
    now: NOW,
    infra,
    mapping: o.mapping ?? mapping,
    origins,
    categories,
    integrations: o.integrations ?? pinned,
  });
const failing = async (o?: Parameters<typeof pre>[0]) =>
  (await pre(o)).checks.filter((c) => c.required && !c.pass).map((c) => c.id);

function fakeRest(status: "completed" | "running" = "completed") {
  return new FakeRestToolClient({
    treg_maps: {
      "mapsdata.web.scrape.job.validate": {
        inputSchema: catalog("mapsdata.web.scrape.job.validate"),
        result: fx("treg/job-validate.json").body,
      },
      "mapsdata.web.scrape.job.start": {
        inputSchema: catalog("mapsdata.web.scrape.job.start"),
        result: fx("treg/job-start.json").body,
        cost_usd: 0.5,
      },
      "mapsdata.web.scrape.job.status": {
        inputSchema: catalog("mapsdata.web.scrape.job.status"),
        result: fx(`treg/job-status-${status}.json`).body,
      },
      "mapsdata.web.scrape.job.results": {
        inputSchema: catalog("mapsdata.web.scrape.job.results"),
        result: fx("treg/job-results.json").body,
      },
    },
  });
}

async function registry(rest: FakeRestToolClient) {
  clearSchemaCache();
  const tools = new ToolRegistry(storage, infra);
  const store = new FakeKeyStore();
  await store.put("TREG_API_TOKEN", "treg-planted-token-0123456789abcdef");
  tools.keys = new KeyRing(store, storage);
  tools.budget = new LocalBudgetPort(new BudgetBook(new MapKv()));
  registerIntegrationTools(tools, {
    storage,
    mcp: new FakeMcpToolClient(),
    rest,
    sources,
    config: pinned,
  });
  return tools;
}

beforeEach(async () => {
  storage = await openSqliteStorage(":memory:");
  sources = new SourceRegistry({ storage, fetchers: {} });
  await sources.sync();
  pinned = await pinnedConfig();
  await storage.cells.define(cellDefinitions(mapping, categories));
});

describe("A. the approved run: 33 standing cells, £49.50", () => {
  it("passes: the standing list is the 33 approved cells in priority order, each a configured cell", () => {
    const s = standingCells(origins, mapping, categories);
    expect(s).toHaveLength(33);
    expect(s.every((c) => c.cell_id !== null)).toBe(true);
    expect(new Set(s.map((c) => c.cell_id)).size).toBe(33);
    expect(s.filter((c) => c.cell_id?.startsWith("UK:"))).toHaveLength(21);
    expect(s.filter((c) => c.cell_id?.startsWith("US:"))).toHaveLength(12);
    expect(s[0]?.cell_id).toBe(cellIdFor("UK", MANCHESTER, "Plumber"));
    expect(mapping.budget_gbp).toBe(49.5);
    expect(mapping.phase8?.budget_gbp).toBe(49.5);
    expect(33 * mapping.per_cell_max_cost_gbp).toBeLessThanOrEqual(49.5);
  });

  it("passes: with the setup list done, every required check passes", async () => {
    await setupDone();
    const p = await pre();
    expect(p.active).toBe(true);
    expect(await failing()).toEqual([]);
    expect(p.pass).toBe(true);
    // Archie, 2026-12-08: all six switches are required; the only check shown but not required is the
    // "a cell can map now" count (UK cells waiting for CH data don't stop US cells).
    expect(p.checks.filter((c) => !c.required).map((c) => c.id)).toEqual(["cells_ready"]);
  });

  it("passes: all six other spending playbooks must be stopped (Archie, 2026-12-08): only market_map may run", () => {
    expect([...(mapping.phase8?.stopped_playbooks ?? [])].sort()).toEqual(
      [
        "claim_site",
        "icp_research",
        "lead_enrich",
        "lead_letter",
        "list_build",
        "sme_outreach",
      ].sort(),
    );
    expect(mapping.phase8?.stopped_playbooks).not.toContain(MARKET_MAP_PLAYBOOK);
  });

  it("fails: any one of the six switched off fails the preflight on its own, and nothing maps", async () => {
    await setupDone();
    for (const pb of [
      "sme_outreach",
      "lead_letter",
      "claim_site",
      "lead_enrich",
      "icp_research",
      "list_build",
    ]) {
      await setKillSwitch(storage, { playbook: pb }, false, "archie");
      const p = await pre();
      expect(p.pass).toBe(false);
      expect(p.checks.filter((c) => c.required && !c.pass).map((c) => c.id)).toEqual([
        `stopped:${pb}`,
      ]);
      await setKillSwitch(storage, { playbook: pb }, true, "archie");
    }
    expect((await pre()).pass).toBe(true);
  });

  it("fails: each missing setup item blocks the preflight on its own", async () => {
    await setupDone();
    // Key not saved.
    await storage.keyRegistry.put("TREG_API_TOKEN", { status: "unset" });
    expect(await failing()).toEqual(["key:TREG_API_TOKEN"]);
    await storage.keyRegistry.put("TREG_API_TOKEN", { status: "failing" });
    expect(await failing()).toEqual(["key:TREG_API_TOKEN"]);
    await storage.keyRegistry.put("TREG_API_TOKEN", { status: "ok" });
    // Tools not pinned.
    expect(await failing({ integrations: loadIntegrationsConfig() })).toEqual(["pins"]);
    // Global switch on.
    await setKillSwitch(storage, "global", true, "archie");
    expect(await failing()).toEqual(["global_switch"]);
    await setKillSwitch(storage, "global", false, "archie");
    // market_map's own switch on.
    await setKillSwitch(storage, { playbook: MARKET_MAP_PLAYBOOK }, true, "archie");
    expect(await failing()).toEqual([`switch:${MARKET_MAP_PLAYBOOK}`]);
    await setKillSwitch(storage, { playbook: MARKET_MAP_PLAYBOOK }, false, "archie");
    // A sending playbook's switch off.
    await setKillSwitch(storage, { playbook: "sme_outreach" }, false, "archie");
    expect(await failing()).toEqual(["stopped:sme_outreach"]);
    await setKillSwitch(storage, { playbook: "sme_outreach" }, true, "archie");
    // A different budget or cell count from the approved one.
    expect(await failing({ mapping: { ...mapping, budget_gbp: 60 } })).toEqual(["budget"]);
    const p8 = mapping.phase8 as NonNullable<MappingConfig["phase8"]>;
    expect(
      await failing({ mapping: { ...mapping, phase8: { ...p8, standing_cells: 34 } } }),
    ).toEqual(["standing_list"]);
  });

  it("fails: the Maps source not connected blocks the preflight", async () => {
    await setupDone();
    const fresh = await openSqliteStorage(":memory:");
    const keep = storage;
    storage = fresh;
    sources = new SourceRegistry({ storage, fetchers: {} });
    await sources.sync();
    await storage.cells.define(cellDefinitions(mapping, categories));
    await storage.keyRegistry.put("TREG_API_TOKEN", { status: "set" });
    await setKillSwitch(storage, "global", false, "archie");
    for (const pb of mapping.phase8?.stopped_playbooks ?? [])
      await setKillSwitch(storage, { playbook: pb }, true, "archie");
    expect(await failing()).toEqual(["source:treg_local_business"]);
    storage = keep;
  });

  it("passes: once Phase 8's end is recorded the preflight is inactive (mapping runs as before)", async () => {
    await setupDone();
    await endPhase(storage, PHASE8, "archie", NOW.toISOString());
    const p = await pre();
    expect(p.active).toBe(false);
    expect(p.pass).toBe(false);
  });
});

describe("A. UK cells wait for Companies House data; US cells may run first", () => {
  it("passes: with no CH companies, every UK cell shows 'waiting for CH data' and US cells are ready", async () => {
    await setupDone();
    const p = await pre();
    const uk = p.cells.filter((c) => c.market === "UK");
    const us = p.cells.filter((c) => c.market === "US");
    expect(
      uk.every((c) => c.status === "waiting_ch_data" && c.label === "waiting for CH data"),
    ).toBe(true);
    expect(uk.every((c) => c.ch_companies === 0)).toBe(true);
    expect(us.every((c) => c.status === "ready")).toBe(true);
    expect(p.ready).toEqual(us.map((c) => c.cell_id));
    // Waiting for CH data doesn't fail the preflight: US cells can run.
    expect(p.pass).toBe(true);
  });

  it("passes: a borough with at least one CH company makes its UK cells ready; others keep waiting", async () => {
    await seedCompany(MANCHESTER);
    const p = await pre();
    for (const c of p.cells.filter((x) => x.market === "UK"))
      expect(c.status).toBe(c.region_code === MANCHESTER ? "ready" : "waiting_ch_data");
    expect(p.cells.find((c) => c.region_code === MANCHESTER)?.ch_companies).toBe(1);
  });

  it("fails: runMarketMap skips held UK cells before filling its slots, so US cells run first", async () => {
    await setupDone();
    const p = await pre();
    const rest = fakeRest();
    const out = await runMarketMap(
      {
        storage,
        tools: await registry(rest),
        download: async () => CSV,
        now: () => NOW,
        sleep: async () => {},
        mapping,
        categories,
      },
      { maxCells: 5, only: p.cells.map((c) => c.cell_id) },
    );
    const tried = [...out.mapped, ...out.waiting, ...out.failed.map((f) => f.cell_id)];
    expect(tried).toHaveLength(5);
    expect(tried.every((id) => id.startsWith("US:"))).toBe(true);
    expect(out.waiting_ch_data).toHaveLength(21);
    expect(out.waiting_ch_data.every((id) => id.startsWith("UK:"))).toBe(true);
    // Nothing outside the standing list was even considered.
    const standing = new Set(p.cells.map((c) => c.cell_id));
    expect([...tried, ...out.waiting_ch_data].every((id) => standing.has(id))).toBe(true);
  });

  it("fails: map_cell itself refuses a UK cell with no CH companies (defence in depth), spending nothing", async () => {
    await setupDone();
    const rest = fakeRest();
    const id = cellIdFor("UK", MANCHESTER, "Plumber");
    const task = await mapCellTask(storage, id, mapping, NOW, false);
    const r = await mapCellNode(
      { cell_id: id },
      {
        storage,
        now: () => NOW,
        synthetic: false,
        run_id: task.task_id,
        tools: await registry(rest),
        task,
        download: async () => CSV,
        sleep: async () => {},
        mapping,
        categories,
      },
    );
    expect(r.status === "failed" && r.detail).toMatch(/waiting for CH data/);
    expect(rest.calls).toHaveLength(0);
    expect(await storage.cellRuns.forCell(id)).toEqual([]);
  });

  it("passes: with CH data for Manchester, its standing cells join the queue; other boroughs keep waiting", async () => {
    await setupDone();
    await seedCompany(MANCHESTER);
    const p = await pre();
    const scrape = p.cells.map((c, i) => ({
      cell_id: c.cell_id,
      reason: "standing" as const,
      boost: 3_000_000 - i,
      due_now: false,
    }));
    const out = await runMarketMap(
      {
        storage,
        tools: await registry(fakeRest()),
        download: async () => CSV,
        now: () => NOW,
        sleep: async () => {},
        mapping,
        categories,
      },
      // Three cells fit under S0's £5 a day at £1.50 each.
      { maxCells: 3, only: p.cells.map((c) => c.cell_id), scrape },
    );
    const tried = [...out.mapped, ...out.waiting, ...out.failed.map((f) => f.cell_id)];
    // The approved order puts Manchester first, so its cells take the slots.
    expect(tried).toHaveLength(3);
    expect(tried.every((id) => id.startsWith(`UK:${MANCHESTER}:`))).toBe(true);
    expect(out.waiting_ch_data).toHaveLength(14);
    expect(out.waiting_ch_data.some((id) => id.startsWith(`UK:${MANCHESTER}:`))).toBe(false);
  });
});

describe("B. market_map at S2 for Phase 8 only, back to S0 when it ends", () => {
  const deps = (): DecisionDeps => ({
    storage,
    cfg: infra,
    dcfg: loadDecisionsConfig(),
    now: () => NOW,
  });

  it("passes: the card opens once, changes nothing until Archie decides, and keeps S0 by default", async () => {
    const id = await openPhase8TierCard({ ...deps(), mapping });
    expect(id).not.toBeNull();
    const x = await storage.decisions.get(id as string);
    expect(x).toMatchObject({
      type: "spend_tier",
      source_ref: "spend_tier:market_map:S2",
      safe_default: "keep",
      status: "open",
    });
    expect(x?.summary).toMatch(/£20.*£5.*£20 global daily cap is unchanged/);
    expect(await openPhase8TierCard({ ...deps(), mapping })).toBeNull();
    expect(await spendTier(storage, MARKET_MAP_PLAYBOOK, NOW)).toBe("S0");
    await decide(deps(), id as string, "keep", "archie");
    expect(await spendTier(storage, MARKET_MAP_PLAYBOOK, NOW)).toBe("S0");
    // Not reopened after "keep".
    expect(await openPhase8TierCard({ ...deps(), mapping })).toBeNull();
  });

  it("fails: nobody raises the tier without Archie's recorded approval, temporary or not", async () => {
    await expect(
      setSpendTier(storage, MARKET_MAP_PLAYBOOK, "S2", {
        by: "agent",
        temporary: { until_phase: PHASE8, backstop_days: 30, at: NOW },
      }),
    ).rejects.toThrow(/recorded approval/);
    expect(await spendTier(storage, MARKET_MAP_PLAYBOOK, NOW)).toBe("S0");
  });

  it("passes: raised by Archie, the cap is £20; recording Phase 8's end puts it back to £5 on the next read", async () => {
    const id = (await openPhase8TierCard({ ...deps(), mapping })) as string;
    await decide(deps(), id, "raise", "archie");
    const tier = await spendTier(storage, MARKET_MAP_PLAYBOOK, NOW);
    expect(tier).toBe("S2");
    expect(playbookDailyCap(infra, MARKET_MAP_PLAYBOOK, tier)).toBe(20);
    expect(infra.caps.global_per_day_gbp).toBe(20);
    expect(await storage.controls.get(K.spendTierExpiry(MARKET_MAP_PLAYBOOK))).toEqual({
      reverts_to: "S0",
      until_phase: PHASE8,
      by_date: "2027-01-06T10:00:00.000Z",
    });
    await endPhase(storage, PHASE8, "archie", NOW.toISOString());
    const after = await spendTier(storage, MARKET_MAP_PLAYBOOK, NOW);
    expect(after).toBe("S0");
    expect(playbookDailyCap(infra, MARKET_MAP_PLAYBOOK, after)).toBe(5);
    expect(await storage.controls.get(K.spendTier(MARKET_MAP_PLAYBOOK))).toBe("S0");
    expect(await storage.controls.get(K.spendTierExpiry(MARKET_MAP_PLAYBOOK))).toBeNull();
    const alerts = await storage.alerts.list({ limit: 20 });
    expect(alerts.some((a) => /temporary raise ended: outbound_8 ended/.test(a.message))).toBe(
      true,
    );
  });

  it("passes: the backstop reverts it after 30 days even if Phase 8's end is never recorded", async () => {
    const id = (await openPhase8TierCard({ ...deps(), mapping })) as string;
    await decide(deps(), id, "raise", "archie");
    expect(await spendTier(storage, MARKET_MAP_PLAYBOOK, new Date("2027-01-06T09:59:59Z"))).toBe(
      "S2",
    );
    expect(await spendTier(storage, MARKET_MAP_PLAYBOOK, new Date("2027-01-06T10:00:00Z"))).toBe(
      "S0",
    );
  });

  it("passes: no tier card once Phase 8 has ended, and other playbooks' tiers are untouched", async () => {
    await endPhase(storage, PHASE8, "archie", NOW.toISOString());
    expect(await openPhase8TierCard({ ...deps(), mapping })).toBeNull();
    expect(await spendTier(storage, "sme_outreach", NOW)).toBe("S0");
  });
});

describe("End Phase 8 also stops mapping (Archie, 2026-12-09)", () => {
  const mapDeps = async (rest: FakeRestToolClient, m: MappingConfig = mapping) => ({
    storage,
    tools: await registry(rest),
    download: async () => CSV,
    now: () => NOW,
    sleep: async () => {},
    mapping: m,
    categories,
  });
  // Two quick polls, so a still-running provider job leaves the run "polling".
  const shortPoll = { ...mapping, poll: { interval_ms: 1, max_polls: 2 } };

  it("control: before ending, the same mapping run does reach the (fake) Maps provider", async () => {
    await setupDone();
    const rest = fakeRest();
    await runMarketMap(await mapDeps(rest), { maxCells: 1 });
    expect(rest.calls.length).toBeGreaterThan(0);
  });

  it("fails: after End Phase 8, zero map calls and no spend, even with budget left", async () => {
    await setupDone();
    const r = await endPhase8(storage, "archie", NOW.toISOString());
    expect(r).toEqual({ ended: true, already: false, cancelled: [] });
    // Both written together: Phase 8's end and market_map's own switch ON.
    expect(await storage.controls.get(K.phaseEnded(PHASE8))).not.toBeNull();
    expect(await storage.controls.get(K.playbook(MARKET_MAP_PLAYBOOK))).toBe(true);
    const before = await storage.cellRuns.budgetUsed();
    expect(before).toEqual({ spent: 0, in_flight: 0 });
    expect(mapping.budget_gbp).toBe(49.5);
    const rest = fakeRest();
    await runMarketMap(await mapDeps(rest), { maxCells: 5 });
    expect(rest.calls).toEqual([]);
    expect((await storage.cellRuns.budgetUsed()).spent).toBe(0);
    const live = (await storage.costEvents.range({ from: "2000-01-01", to: "2100-01-01" })).filter(
      (e) => !e.dry_run && e.amount_gbp > 0,
    );
    expect(live).toEqual([]);
  });

  it("fails: with the global switch on, map_cell makes no call at all (not even the free validate)", async () => {
    await setupDone();
    await setKillSwitch(storage, "global", true, "archie");
    const rest = fakeRest();
    const id = cellIdFor("US", "12057", "Plumber");
    const task = await mapCellTask(storage, id, mapping, NOW, false);
    const r = await mapCellNode(
      { cell_id: id },
      {
        storage,
        now: () => NOW,
        synthetic: false,
        run_id: task.task_id,
        tools: await registry(rest),
        task,
        download: async () => CSV,
        sleep: async () => {},
        mapping,
        categories,
      },
    );
    expect(r.status === "failed" && r.detail).toMatch(/kill switch on/);
    expect(rest.calls).toEqual([]);
    expect(await storage.cellRuns.forCell(id)).toEqual([]);
  });

  it("passes: ending again keeps the switch ON (and switches it back on if someone turned it off)", async () => {
    await endPhase8(storage, "archie", NOW.toISOString());
    await setKillSwitch(storage, { playbook: MARKET_MAP_PLAYBOOK }, false, "someone");
    expect(await endPhase8(storage, "archie", NOW.toISOString())).toEqual({
      ended: true,
      already: true,
      cancelled: [],
    });
    expect(await storage.controls.get(K.playbook(MARKET_MAP_PLAYBOOK))).toBe(true);
  });

  it("passes: a job still running at End Phase 8 is cancelled, its records kept, and never resumed", async () => {
    await setupDone();
    const id = cellIdFor("US", "12057", "Plumber");
    // A run that started a provider job and is still polling.
    const running = fakeRest("running");
    const first = await runMarketMap(await mapDeps(running, shortPoll), {
      maxCells: 1,
      only: [id],
    });
    expect(first.waiting).toEqual([id]);
    const [run] = await storage.cellRuns.forCell(id);
    expect(run?.status).toBe("polling");
    expect(run?.provider_job_id).not.toBeNull();
    const kept = { ...run };
    const spentBefore = (await storage.cellRuns.budgetUsed()).spent;

    const r = await endPhase8(storage, "archie", NOW.toISOString());
    expect(r.cancelled).toEqual([`${run?.run_id}:${id}`]);
    const [after] = await storage.cellRuns.forCell(id);
    // Recorded as cancelled; what it recorded (provider job, rows, cost) is kept.
    expect(after).toMatchObject({
      status: "cancelled",
      error: CANCELLED_AT_PHASE8_END,
      provider_job_id: kept.provider_job_id,
      rows: kept.rows,
      with_email: kept.with_email,
      cost_gbp: kept.cost_gbp,
      finished_at: NOW.toISOString(),
    });
    expect((await storage.tasks.get(run?.run_id as string))?.status).toBe("cancelled");
    // Never under-counted: the cancelled run holds its full cap as spent, nothing as in flight.
    expect(await storage.cellRuns.budgetUsed()).toEqual({
      spent: spentBefore + Math.max(kept.cost_gbp ?? 0, kept.max_cost_gbp ?? 0),
      in_flight: 0,
    });
    expect(await storage.cellRuns.inFlight()).toEqual([]);

    // Archie switches market_map back on (and the global switch is off): still nothing maps or resumes.
    await setKillSwitch(storage, { playbook: MARKET_MAP_PLAYBOOK }, false, "archie");
    const rest = fakeRest();
    const again = await runMarketMap(await mapDeps(rest), { maxCells: 5 });
    expect(again.stopped).toMatch(/newly approved plan/);
    expect([...again.mapped, ...again.waiting]).toEqual([]);
    // Calling map_cell directly with the cancelled run's own task: refused, nothing called.
    const task = (await storage.tasks.get(run?.run_id as string)) as Parameters<
      typeof mapCellNode
    >[1]["task"];
    const direct = await mapCellNode(
      { cell_id: id },
      {
        storage,
        now: () => NOW,
        synthetic: false,
        run_id: task.task_id,
        tools: await registry(rest),
        task,
        download: async () => CSV,
        sleep: async () => {},
        mapping,
        categories,
      },
    );
    expect(direct.status).toBe("failed");
    expect(rest.calls).toEqual([]);
    expect((await storage.cellRuns.forCell(id)).map((x) => x.status)).toEqual(["cancelled"]);
  });

  it("fails: even a cancelled run alone (Phase 8 not ended, switches off) is never resumed", async () => {
    await setupDone();
    const id = cellIdFor("US", "12057", "Plumber");
    await runMarketMap(await mapDeps(fakeRest("running"), shortPoll), {
      maxCells: 1,
      only: [id],
    });
    const [run] = await storage.cellRuns.forCell(id);
    await storage.cellRuns.cancel(run?.run_id as string, id, "test", NOW.toISOString());
    const rest = fakeRest();
    const task = (await storage.tasks.get(run?.run_id as string)) as Parameters<
      typeof mapCellNode
    >[1]["task"];
    const r = await mapCellNode(
      { cell_id: id },
      {
        storage,
        now: () => NOW,
        synthetic: false,
        run_id: task.task_id,
        tools: await registry(rest),
        task,
        download: async () => CSV,
        sleep: async () => {},
        mapping,
        categories,
      },
    );
    expect(r.status === "failed" && r.detail).toMatch(/was cancelled/);
    expect(rest.calls).toEqual([]);
  });
});

describe("A first load in progress stops all mapping (go-live, Archie 2026-12-12)", () => {
  /** Every row of every placed table (core, facts, telemetry), so "no writes" means exactly that. */
  const snapshot = async () => {
    const d = (storage as unknown as { driver: { all: (q: string) => Promise<unknown[]> } }).driver;
    const out: Record<string, string> = {};
    for (const [t, store] of Object.entries(PLACEMENT)) {
      if (store === "local") continue;
      // A few placed tables live in a Durable Object, not in SQLite here; those are skipped.
      const rows = await d.all(`SELECT * FROM ${t}`).catch(() => null);
      if (rows) out[t] = JSON.stringify(rows);
    }
    expect(Object.keys(out)).toEqual(expect.arrayContaining(["businesses", "market_cell_runs"]));
    return out;
  };
  /** The exact statement prod:first-load applies to production's core database when it starts. */
  const lock = () =>
    (storage as unknown as { driver: { run: (q: string) => Promise<unknown> } }).driver.run(
      lockSql("load-test", NOW.toISOString()),
    );
  const deps = async (rest: FakeRestToolClient) => ({
    storage,
    tools: await registry(rest),
    download: async () => CSV,
    now: () => NOW,
    sleep: async () => {},
    mapping,
    categories,
  });

  it("passes: the lock key is the one prod:first-load writes", () => {
    expect(K.firstLoadLock).toBe(FIRST_LOAD_LOCK);
  });

  it("fails: with every switch off and the preflight passing, runMarketMap makes zero calls and zero writes", async () => {
    await setupDone();
    expect((await pre()).pass).toBe(true);
    await lock();
    const before = await snapshot();
    const rest = fakeRest();
    const r = await runMarketMap(await deps(rest), { maxCells: 5 });
    expect(r.stopped).toMatch(/first load is in progress \(load load-test/);
    expect(r.mapped).toEqual([]);
    expect(rest.calls).toEqual([]);
    expect(await snapshot()).toEqual(before);
  });

  it("fails: map_cell itself refuses during a load (defence in depth): no call, no run, no write", async () => {
    await setupDone();
    const rest = fakeRest();
    const id = cellIdFor("US", "12057", "Plumber");
    const task = await mapCellTask(storage, id, mapping, NOW, false);
    await lock();
    const before = await snapshot();
    const r = await mapCellNode(
      { cell_id: id },
      {
        storage,
        now: () => NOW,
        synthetic: false,
        run_id: task.task_id,
        tools: await registry(rest),
        task,
        download: async () => CSV,
        sleep: async () => {},
        mapping,
        categories,
      },
    );
    expect(r.status === "failed" && r.detail).toMatch(/first load is in progress/);
    expect(rest.calls).toEqual([]);
    expect(await snapshot()).toEqual(before);
  });

  it("passes: once the load is verified and the lock cleared, the same run maps again", async () => {
    await setupDone();
    await lock();
    // The exact statement prod:first-load applies to production after verifying the load.
    await (storage as unknown as { driver: { run: (q: string) => Promise<unknown> } }).driver.run(
      unlockSql(),
    );
    expect(await storage.controls.get(K.firstLoadLock)).toBeNull();
    const rest = fakeRest();
    const r = await runMarketMap(await deps(rest), { maxCells: 1 });
    expect(r.stopped).toBeNull();
    expect(rest.calls.length).toBeGreaterThan(0);
  });
});
