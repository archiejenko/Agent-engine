import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
  type IntegrationsConfig,
  loadInfraConfig,
  loadIntegrationsConfig,
  loadMappingConfig,
  loadMapsCategories,
  loadModelsConfig,
  loadOffersConfig,
  type MappingConfig,
  rawConfig,
} from "@ae/config";
import { cellIdFor } from "@ae/contracts";
import {
  BudgetBook,
  clearSchemaCache,
  KeyRing,
  LocalBudgetPort,
  MapKv,
  maxChargeUsd,
  pinHash,
  registerIntegrationTools,
  setKillSwitch,
  ToolRegistry,
} from "@ae/infra";
import { FakeKeyStore, FakeMcpToolClient, FakeRestToolClient } from "@ae/ports";
import type { CellMember, Storage, StoredTask } from "@ae/storage";
import { openSqliteStorage } from "@ae/storage/sqlite";
import { normaliseName, SourceRegistry } from "@ae/verification";
import { beforeEach, describe, expect, it } from "vitest";
import { MAP_CELL_TOOLS, mapCellNode, mapCellTask, runMarketMap } from "../map-cell.ts";
import { MapsCsvError, parseMapsCsv } from "../maps-csv.ts";
import {
  aggregateMembers,
  cellDefinitions,
  computeBurn,
  importRegistryCounts,
  remapDeltas,
} from "../market-map.ts";

/**
 * Outbound overhaul Phase 2 (PLAN-outbound.md §3.3, §11 Phase 2): map_cell on the fake treg client and
 * recorded fixtures. No network, no model, no key value anywhere we keep.
 */

const FIX = join(import.meta.dirname, "../../../ports/fixtures");
const fx = (p: string) =>
  JSON.parse(readFileSync(join(FIX, p), "utf8")) as { body: unknown; status: number };
const catalog = (id: string) =>
  (JSON.parse(readFileSync(join(FIX, `treg/catalog-${id}.json`), "utf8")) as { input: unknown })
    .input;
const infra = loadInfraConfig();
const cfg = loadMappingConfig();
const categories = loadMapsCategories();
const offers = loadOffersConfig();
const USD_TO_GBP = loadModelsConfig().usd_to_gbp;
const BOLTON = cellIdFor("UK", "E08000001", "Plumber");
const TREG_KEY = "treg-planted-token-0123456789abcdef";

const CSV = readFileSync(join(FIX, "treg/scrape-sample.csv"), "utf8");
const POSTCODES: Record<string, string> = {
  "BL1 1AA": "E08000001",
  "BL2 2BB": "E08000001",
  "BL4 3CC": "E08000001",
  "WN1 4DD": "E08000010",
};
const HEADER =
  "query,name,phone,email,website,domain,address,city,state,zip_code,rating,review_count,categories,business_status,claimed,working_hours,google_maps_url";
const row = (name: string, email: string, website: string, pc: string, rating: number, n: number) =>
  `Plumber,${name},,${email},${website},,"1 Street, Bolton ${pc}",Bolton,England,${pc},${rating},${n},Plumber,Open,Yes,,https://maps.google.com/?cid=${[...name].reduce((a, c) => a + c.charCodeAt(0), 1_000_000)}`;

async function pinnedConfig(): Promise<IntegrationsConfig> {
  const raw = structuredClone(rawConfig.integrations) as IntegrationsConfig;
  for (const sv of raw.servers.filter((x) => x.server.startsWith("treg_")))
    for (const t of sv.tools) t.schema_sha256 = await pinHash(catalog(t.remote_tool));
  return loadIntegrationsConfig(raw);
}

function fakeRest(status: "completed" | "running" = "completed", costUsd = 1.71) {
  return new FakeRestToolClient({
    treg_maps: {
      "mapsdata.web.scrape.job.validate": {
        inputSchema: catalog("mapsdata.web.scrape.job.validate"),
        result: fx("treg/job-validate.json").body,
      },
      "mapsdata.web.scrape.job.start": {
        inputSchema: catalog("mapsdata.web.scrape.job.start"),
        result: fx("treg/job-start.json").body,
        cost_usd: costUsd,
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
    treg_people: {
      "treg.people.email.find": {
        inputSchema: catalog("treg.people.email.find"),
        result: fx("treg/people-hit.json").body,
        cost_usd: 0.00095,
      },
    },
    neverbounce: {
      "single/check": { inputSchema: null, result: fx("neverbounce/single-check-valid.json").body },
    },
  });
}

let storage: Storage;
let sources: SourceRegistry;
let integrations: IntegrationsConfig;

async function registry(rest: FakeRestToolClient): Promise<ToolRegistry> {
  clearSchemaCache();
  const tools = new ToolRegistry(storage, infra);
  const store = new FakeKeyStore();
  await store.put("TREG_API_TOKEN", TREG_KEY);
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

async function seedEntity() {
  const run = (await storage.runs.start({ kind: "test-seed" })).run_id;
  await storage.entities.upsertMany(
    [
      {
        entity_id: "12345678",
        name: "EXAMPLE PLUMBING LIMITED",
        name_normalised: normaliseName("EXAMPLE PLUMBING LIMITED"),
        postcode: "BL1 1AA",
        lad_code: "E08000001",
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

let now = new Date("2026-12-05T10:00:00Z");
const envFor = (tools: ToolRegistry, task: StoredTask, csv = CSV, m: MappingConfig = cfg) => ({
  storage,
  now: () => now,
  synthetic: false,
  run_id: task.task_id,
  tools,
  task,
  download: async () => csv,
  ladForPostcode: async (pc: string) => POSTCODES[pc] ?? null,
  sleep: async () => {},
  mapping: m,
  categories,
  offers,
});

beforeEach(async () => {
  now = new Date("2026-12-05T10:00:00Z");
  storage = await openSqliteStorage(":memory:");
  sources = new SourceRegistry({ storage, fetchers: {} });
  await sources.sync();
  await sources.connect("treg_local_business", "outbound phase 2 test");
  integrations = await pinnedConfig();
  await storage.cells.define(cellDefinitions(cfg, categories));
  await seedEntity();
  await setKillSwitch(storage, "global", false, "test");
});

describe("Maps CSV parser (PLAN-outbound.md §3.4)", () => {
  const free = cfg.free_mail_domains;

  it("passes: keeps the known columns; drops review text, owner names and free-mail addresses", () => {
    const text = `${HEADER},reviews,owner_name\nPlumber,Dave's Drains,,davesdrains@gmail.com,,,"2 Road, Bolton BL2 2BB",Bolton,England,BL2 2BB,3.9,7,Plumber,Open,No,,https://maps.google.com/?cid=1000000000000000002,"Awful, said Pat Reviewer",Owner Person\n`;
    const rows = parseMapsCsv(text, free);
    expect(rows).toHaveLength(1);
    const r = rows[0] as (typeof rows)[number];
    expect(r.email).toBeNull();
    expect(r.has_email).toBe(true);
    expect(r.free_mail).toBe(true);
    expect(r.cid).toBe("1000000000000000002");
    const kept = JSON.stringify(rows).toLowerCase();
    for (const p of ["pat reviewer", "owner person", "awful", "gmail.com"])
      expect(kept).not.toContain(p);
  });

  it("passes: a social page isn't a website; a business address survives", () => {
    const rows = parseMapsCsv(
      `${HEADER}\n${row("Fb Only", "info@fbonly.co.uk", "https://www.facebook.com/fbonly", "BL1 1AA", 4, 3)}\n`,
      free,
    );
    expect(rows[0]?.has_website).toBe(false);
    expect(rows[0]?.email).toBe("info@fbonly.co.uk");
  });

  it("fails: a file missing a column we rely on is refused as schema drift, never half-read", () => {
    const drifted = CSV.replace("review_count", "reviews_total");
    expect(() => parseMapsCsv(drifted, free)).toThrow(MapsCsvError);
    try {
      parseMapsCsv(drifted, free);
    } catch (e) {
      expect((e as MapsCsvError).failure).toBe("schema_drift");
    }
  });

  it("fails: map_cell turns a drifted file into a failed run with failure schema_drift", async () => {
    const tools = await registry(fakeRest());
    const task = await mapCellTask(storage, BOLTON, cfg, now, false);
    const r = await mapCellNode(
      { cell_id: BOLTON },
      envFor(tools, task, CSV.replace("zip_code", "postcode")),
    );
    expect(r.status).toBe("failed");
    if (r.status === "failed") expect(r.failure).toBe("schema_drift");
    expect((await storage.cellRuns.get(task.task_id, BOLTON))?.status).toBe("failed");
    expect(await storage.cellMembers.forCell(BOLTON)).toEqual([]);
  });
});

describe("mapping budget and provider cap (Archie: £50, £1.50 a cell)", () => {
  it("passes: the cap goes to the provider as its hold; total_limit is what the cap pays for", async () => {
    const rest = fakeRest();
    const tools = await registry(rest);
    const task = await mapCellTask(storage, BOLTON, cfg, now, false);
    const r = await mapCellNode({ cell_id: BOLTON }, envFor(tools, task));
    expect(r.status).toBe("done");
    const start = rest.calls.filter((c) => c.tool === "mapsdata.web.scrape.job.start");
    expect(start).toHaveLength(1);
    const c = start[0] as (typeof start)[number];
    expect(c.header_values["X-Treg-Route-Max-Cost"]).toBe(maxChargeUsd(1.5, USD_TO_GBP).toFixed(2));
    expect((c.body as { total_limit: number }).total_limit).toBe(900);
    expect(c.body).toMatchObject({ query: "Plumber", country: "uk", limit_basis: "rows" });
  });

  it("fails: the cell that would take spend past £50 is refused before any paid call", async () => {
    // £49 already spent: £1 left, a cell can cost £1.50.
    for (let i = 0; i < 2; i++) {
      const id = `seed-${i}`;
      await storage.cellRuns.start({
        run_id: id,
        cell_id: BOLTON,
        max_cost_gbp: 1.5,
        synthetic: false,
      });
      await storage.cellRuns.update(id, BOLTON, { status: "done", cost_gbp: 24.5 });
    }
    const rest = fakeRest();
    const tools = await registry(rest);
    const task = await mapCellTask(storage, BOLTON, cfg, now, false);
    const r = await mapCellNode({ cell_id: BOLTON }, envFor(tools, task));
    expect(r.status).toBe("failed");
    if (r.status === "failed") expect(r.failure).toBe("over_budget");
    expect(rest.calls).toHaveLength(0);
    expect((await storage.cellRuns.get(task.task_id, BOLTON))?.status).toBe("over_budget");
  });

  it("passes: with £1.50 left exactly, the cell runs", async () => {
    await storage.cellRuns.start({
      run_id: "seed",
      cell_id: BOLTON,
      max_cost_gbp: 1.5,
      synthetic: false,
    });
    // Exactly one cell's cap left, whatever the configured budget (£49.50 since Archie's Phase 8 approval).
    await storage.cellRuns.update("seed", BOLTON, {
      status: "done",
      cost_gbp: cfg.budget_gbp - cfg.per_cell_max_cost_gbp,
    });
    const tools = await registry(fakeRest());
    const task = await mapCellTask(storage, BOLTON, cfg, now, false);
    expect((await mapCellNode({ cell_id: BOLTON }, envFor(tools, task))).status).toBe("done");
  });

  it("fails: a job in flight holds its cap against the budget", async () => {
    await storage.cellRuns.start({
      run_id: "a",
      cell_id: BOLTON,
      max_cost_gbp: 1.5,
      synthetic: false,
    });
    await storage.cellRuns.update("a", BOLTON, { status: "done", cost_gbp: 47.5 });
    await storage.cellRuns.start({
      run_id: "b",
      cell_id: BOLTON,
      max_cost_gbp: 1.5,
      synthetic: false,
    });
    await storage.cellRuns.update("b", BOLTON, { status: "polling" });
    const tools = await registry(fakeRest());
    const task = await mapCellTask(storage, BOLTON, cfg, now, false);
    const r = await mapCellNode({ cell_id: BOLTON }, envFor(tools, task));
    expect(r.status === "failed" && r.failure).toBe("over_budget");
  });

  it("passes: runMarketMap stops at the budget instead of trying every cell", async () => {
    await storage.cellRuns.start({
      run_id: "s",
      cell_id: BOLTON,
      max_cost_gbp: 1.5,
      synthetic: false,
    });
    await storage.cellRuns.update("s", BOLTON, { status: "done", cost_gbp: 49 });
    const rest = fakeRest();
    const out = await runMarketMap(
      { storage, tools: await registry(rest), download: async () => CSV, sleep: async () => {} },
      { maxCells: 5 },
    );
    expect(out.mapped).toEqual([]);
    expect(out.failed).toHaveLength(1);
    expect(out.stopped).toMatch(/mapping budget/);
    expect(rest.calls).toHaveLength(0);
  });
});

describe("map_cell calls nothing but its four mapping tools", () => {
  it("fails: the registry refuses people finder, NeverBounce and report tools for the mapping step", async () => {
    const tools = await registry(fakeRest());
    const task = await mapCellTask(storage, BOLTON, cfg, now, false);
    const ctx = { task, role: "researcher" as const, step_tools: [...MAP_CELL_TOOLS] };
    // Registered and paid, but not this step's: refused by the step list before anything runs.
    for (const t of ["people_email_find", "verify_email"])
      await expect(tools.call(t, {}, ctx)).rejects.toThrow(/not listed for this playbook step/);
  });

  it("passes: a full run calls only the mapping tools, and no model port exists in its env", async () => {
    const rest = fakeRest();
    const tools = await registry(rest);
    const task = await mapCellTask(storage, BOLTON, cfg, now, false);
    const env = envFor(tools, task);
    expect(Object.keys(env)).not.toContain("model");
    expect(Object.keys(env)).not.toContain("batch");
    await mapCellNode({ cell_id: BOLTON }, env);
    expect([...new Set(rest.calls.map((c) => c.tool))].sort()).toEqual([
      "mapsdata.web.scrape.job.results",
      "mapsdata.web.scrape.job.start",
      "mapsdata.web.scrape.job.status",
      "mapsdata.web.scrape.job.validate",
    ]);
  });
});

describe("rule 17: a crash after start never starts a second job", () => {
  it("passes: resuming the same task replays the recorded job and finishes it", async () => {
    const first = fakeRest("running");
    const task = await mapCellTask(storage, BOLTON, cfg, now, false);
    const short = { ...cfg, poll: { interval_ms: 1, max_polls: 2 } };
    const r1 = await mapCellNode(
      { cell_id: BOLTON },
      envFor(await registry(first), task, CSV, short),
    );
    expect(r1.status).toBe("waiting");
    expect((await storage.cellRuns.get(task.task_id, BOLTON))?.status).toBe("polling");
    expect(first.calls.filter((c) => c.tool.endsWith(".start"))).toHaveLength(1);

    // The worker died; a fresh registry (same storage) resumes the same task.
    const second = fakeRest("completed");
    const again = await mapCellTask(storage, BOLTON, cfg, now, false);
    expect(again.task_id).toBe(task.task_id);
    const r2 = await mapCellNode({ cell_id: BOLTON }, envFor(await registry(second), again));
    expect(r2.status).toBe("done");
    expect(second.calls.filter((c) => c.tool.endsWith(".start"))).toHaveLength(0);
    const run = await storage.cellRuns.get(task.task_id, BOLTON);
    expect(run?.status).toBe("done");
    expect(run?.provider_job_id).toBe("8f2c0000-0000-4000-8000-000000000001");
  });

  it("fails: a second run of a finished task is refused, not re-mapped", async () => {
    const tools = await registry(fakeRest());
    const task = await mapCellTask(storage, BOLTON, cfg, now, false);
    expect((await mapCellNode({ cell_id: BOLTON }, envFor(tools, task))).status).toBe("done");
    const r = await mapCellNode({ cell_id: BOLTON }, envFor(tools, task));
    expect(r.status).toBe("failed");
  });
});

describe("cost on fakes: settled ≤ 1.5 × the catalogue estimate (£0.30)", () => {
  it("passes: the hold is settled down to email rows × £0.0015", async () => {
    const tools = await registry(fakeRest());
    const task = await mapCellTask(storage, BOLTON, cfg, now, false);
    const r = await mapCellNode({ cell_id: BOLTON }, envFor(tools, task));
    expect(r.status).toBe("done");
    const events = await storage.costEvents.forRun(task.task_id);
    const net = events.reduce((t, e) => t + e.amount_gbp, 0);
    // The fixture's job reports 7 rows with an email.
    expect(net).toBeCloseTo(7 * 0.0015, 6);
    expect(net).toBeLessThanOrEqual(1.5 * 0.3);
    expect(events.some((e) => e.unit === "adjustment" && e.amount_gbp < 0)).toBe(true);
    const run = await storage.cellRuns.get(task.task_id, BOLTON);
    expect(run?.cost_gbp).toBeCloseTo(0.0105, 6);
    expect((await storage.cells.get(BOLTON))?.cost_gbp).toBeCloseTo(0.0105, 6);
  });

  it("passes: no key value lands in anything map_cell stored", async () => {
    const tools = await registry(fakeRest());
    const task = await mapCellTask(storage, BOLTON, cfg, now, false);
    await mapCellNode({ cell_id: BOLTON }, envFor(tools, task));
    const kept = JSON.stringify([
      await storage.cellRuns.forCell(BOLTON),
      await storage.cellMembers.forCell(BOLTON),
      await storage.costEvents.forRun(task.task_id),
      await storage.cells.get(BOLTON),
    ]);
    expect(kept).not.toContain(TREG_KEY);
    expect(kept).not.toContain("SECRETSIG");
  });
});

describe("a mapped cell: storage, placement, aggregation", () => {
  it("passes: the sample file lands where a hand count says", async () => {
    const tools = await registry(fakeRest());
    const task = await mapCellTask(storage, BOLTON, cfg, now, false);
    const r = await mapCellNode({ cell_id: BOLTON }, envFor(tools, task));
    if (r.status !== "done") throw new Error(r.status);
    const members = await storage.cellMembers.forCell(BOLTON);
    // Every Bolton member is a stored business with the local origin.
    for (const m of members) {
      expect(await storage.vault.businesses.get(m.business_id)).not.toBeNull();
    }
    expect(members.find((m) => m.business_id === "gb-ch:12345678")?.registry_match).toBe(true);
    const cell = await storage.cells.get(BOLTON);
    expect(cell?.treg_rows).toBe(members.length);
    expect(cell?.mapped_at).toBe(now.toISOString());
    expect(r.output.cells_touched).toContain(BOLTON);
  });
});

describe("aggregation and heatmap numbers match a hand-computed fixture", () => {
  const m = (id: string, o: Partial<CellMember>): CellMember => ({
    cell_id: BOLTON,
    business_id: id,
    market: "UK",
    placed_by: "lad:E08000001",
    registry_match: false,
    recipient_type: "unknown",
    rating: null,
    review_count: null,
    has_website: true,
    domain: "x.co.uk",
    has_email: false,
    free_mail: false,
    claimed: null,
    business_status: "Open",
    first_run_id: "r1",
    last_run_id: "r1",
    first_seen_at: "2026-12-01T00:00:00Z",
    last_seen_at: "2026-12-01T00:00:00Z",
    synthetic: false,
    ...o,
  });
  const members = [
    m("gb-ch:1", {
      registry_match: true,
      recipient_type: "corporate",
      rating: 4.8,
      review_count: 120,
      has_email: true,
    }),
    m("bz:2", {
      has_website: false,
      domain: null,
      rating: 3.2,
      review_count: 4,
      has_email: true,
      free_mail: true,
    }),
    m("bz:3", { has_website: false, domain: null, rating: 4.2, review_count: 30 }),
    m("bz:4", { rating: 4.5, review_count: 9, has_email: true }),
  ];

  it("passes: densities, shares and offer fit", () => {
    const a = aggregateMembers(members, "UK", offers, cfg.signals);
    expect(a.treg_rows).toBe(4);
    expect(a.treg_with_email).toBe(3);
    expect(a.densities.no_website).toEqual({ share: 0.5, n: 4 });
    expect(a.densities.rating_lt_4).toEqual({ share: 0.25, n: 4 });
    expect(a.densities.rating_4_45).toEqual({ share: 0.25, n: 4 });
    expect(a.densities.rating_gte_45).toEqual({ share: 0.5, n: 4 });
    expect(a.densities.reviews_lt_10?.share).toBe(0.5);
    expect(a.densities.reviews_10_50?.share).toBe(0.25);
    expect(a.densities.reviews_gt_50?.share).toBe(0.25);
    expect(a.ch_match_rate).toBe(0.25);
    expect(a.corporate_share).toBe(0.25);
    expect(a.sole_trader_share).toBe(0.75);
    expect(a.free_mail_share).toBe(0.3333);
    expect(a.offer_fit.web_build).toBe(2);
    expect(a.offer_fit.reputation).toBe(2); // bz:2 low rating + few reviews, bz:4 few reviews
    expect(a.offer_fit.marketing).toBe(0); // rank and ads aren't in the Maps file
  });

  it("fails: a US cell never reports Companies House reachability", () => {
    const a = aggregateMembers(
      members.map((x) => ({ ...x, market: "US" as const })),
      "US",
      offers,
      cfg.signals,
    );
    expect(a.ch_match_rate).toBeNull();
    expect(a.corporate_share).toBeNull();
    expect(a.sole_trader_share).toBeNull();
  });

  it("passes: an empty cell reports zeros, and no free-mail share without emails", () => {
    const a = aggregateMembers([], "UK", offers, cfg.signals);
    expect(a.treg_rows).toBe(0);
    expect(a.densities.no_website).toEqual({ share: 0, n: 0 });
    expect(a.free_mail_share).toBeNull();
  });
});

describe("lead burn per cell", () => {
  it("passes: mapped → approved → contacted → cooling / opted out / never contacted", () => {
    const b = computeBurn(
      ["a", "b", "c", "d", "e"],
      [
        { business_id: "a", state: "active" },
        { business_id: "b", state: "cooling" },
        { business_id: "z", state: "active" }, // another cell's business: not counted here
      ],
      new Set(["a", "b"]),
      new Set(["c"]),
    );
    expect(b).toEqual({
      mapped: 5,
      approved: 2,
      contacted: 2,
      cooling_down: 1,
      opted_out: 1,
      never_contacted: 2,
    });
  });
});

describe("re-map deltas → signals", () => {
  const base = (id: string, o: Partial<CellMember> = {}): CellMember => ({
    cell_id: BOLTON,
    business_id: id,
    market: "UK",
    placed_by: "lad:E08000001",
    registry_match: false,
    recipient_type: "unknown",
    rating: 4.5,
    review_count: 20,
    has_website: true,
    domain: "a.co.uk",
    has_email: false,
    free_mail: false,
    claimed: null,
    business_status: "Open",
    first_run_id: "r1",
    last_run_id: "r1",
    first_seen_at: "x",
    last_seen_at: "x",
    synthetic: false,
    ...o,
  });
  const opts = {
    run_id: "r2",
    at: "2027-01-05T00:00:00Z",
    region: "ENG",
    signals: cfg.signals,
    synthetic: false,
  };

  it("passes: a new business, a lost website and a rating move of 0.3+ each raise one signal", () => {
    const prior = new Map([
      ["bz:1", base("bz:1")],
      ["bz:2", base("bz:2", { rating: 4.5 })],
      ["bz:3", base("bz:3", { rating: 4.5 })],
    ]);
    const out = remapDeltas(
      prior,
      [
        base("bz:1", { has_website: false, domain: null }),
        base("bz:2", { rating: 4.1 }),
        base("bz:3", { rating: 4.3 }), // 0.2: below the threshold
        base("bz:4"),
      ],
      { ...opts, firstMapping: false },
    );
    expect(out.map((s) => `${s.definition_id}:${s.business_id}`).sort()).toEqual([
      "lost_website:bz:1",
      "new_business:bz:4",
      "rating_change:bz:2",
    ]);
    for (const s of out) {
      expect(s.lane).toBe("paid_own_use");
      expect(s.untrusted).toBe(true);
      expect(s.signal_key).toMatch(/^maps:/);
    }
  });

  it("fails: a cell's first mapping raises no new_business signals (new to us, not to the market)", () => {
    expect(
      remapDeltas(new Map(), [base("bz:1"), base("bz:2")], { ...opts, firstMapping: true }),
    ).toEqual([]);
  });

  it("passes: re-mapping the cell a month later writes the deltas as signals", async () => {
    const tools = await registry(fakeRest());
    const t1 = await mapCellTask(storage, BOLTON, cfg, now, false);
    const lines = [
      row("Alpha Heating", "info@alpha.co.uk", "https://alpha.co.uk", "BL1 1AA", 4.6, 40),
      row("Beta Boilers", "info@beta.co.uk", "https://beta.co.uk", "BL2 2BB", 4.4, 12),
    ];
    const first = `${HEADER}\n${lines.join("\n")}\n`;
    expect((await mapCellNode({ cell_id: BOLTON }, envFor(tools, t1, first))).status).toBe("done");
    now = new Date("2027-01-06T10:00:00Z");
    const t2 = await mapCellTask(storage, BOLTON, cfg, now, false);
    expect(t2.task_id).not.toBe(t1.task_id);
    const second = `${HEADER}\n${[
      row("Alpha Heating", "info@alpha.co.uk", "", "BL1 1AA", 4.6, 41),
      row("Beta Boilers", "info@beta.co.uk", "https://beta.co.uk", "BL2 2BB", 3.9, 15),
      row("Gamma Gas", "info@gamma.co.uk", "https://gamma.co.uk", "BL4 3CC", 4.8, 3),
    ].join("\n")}\n`;
    const r = await mapCellNode(
      { cell_id: BOLTON },
      envFor(await registry(fakeRest()), t2, second),
    );
    if (r.status !== "done") throw new Error(r.status);
    expect(r.output.signals).toBe(3);
    const members = await storage.cellMembers.forCell(BOLTON);
    expect(members).toHaveLength(3);
    // The first sighting is kept for a business seen before.
    const alpha = members.find((x) => x.domain === null && x.rating === 4.6);
    expect(alpha?.first_run_id).toBe(t1.task_id);
    expect(alpha?.last_run_id).toBe(t2.task_id);
  });
});

describe("registry counts (Companies House × LAD, Census CBP × county)", () => {
  it("passes: UK counts come from the companies we hold; US from the committed CBP file", async () => {
    const r = await importRegistryCounts(storage, { ukAsOf: "2026-12-05" });
    expect(r.uk).toBeGreaterThan(0);
    expect(r.us).toBeGreaterThan(0);
    const bolton = await storage.cells.get(BOLTON);
    expect(bolton?.registry_count).toBe(1);
    expect(bolton?.priority).toBe(1);
    const tampa = await storage.cells.get(cellIdFor("US", "12057", "Plumber"));
    expect(tampa?.registry_count).toBe(631);
  });

  it("fails: a dissolved company isn't counted", async () => {
    const run = (await storage.runs.start({ kind: "t" })).run_id;
    await storage.entities.upsertMany(
      [
        {
          entity_id: "87654321",
          name: "GONE PLUMBING LTD",
          name_normalised: normaliseName("GONE PLUMBING LTD"),
          postcode: "BL2 2BB",
          lad_code: "E08000001",
          company_status: "dissolved",
          accounts_category: null,
          sic_codes: ["43220"],
          charges_count: null,
          incorporation_date: null,
        },
      ],
      run,
    );
    await importRegistryCounts(storage, { ukAsOf: "2026-12-05" });
    expect((await storage.cells.get(BOLTON))?.registry_count).toBe(1);
  });
});
