import {
  agentForPlaybook,
  type InfraConfig,
  loadAgentsConfig,
  loadInfraConfig,
  loadIntegrationsConfig,
  loadMappingConfig,
  loadMapsCategories,
  loadModelsConfig,
  loadOffersConfig,
  type MappingConfig,
  type MappingRegion,
  type MapsCategoriesConfig,
} from "@ae/config";
import { type BusinessOrigin, cellIdFor, type NodeResult, type OffersConfig } from "@ae/contracts";
import {
  externalActionsAllowed,
  firstLoadInProgress,
  insertTaskWithTicket,
  phaseEnded,
  type ToolRegistry,
} from "@ae/infra";
import type { CellMember, Storage, StoredCell, StoredTask } from "@ae/storage";
import { MapsCsvError, type MapsRow, parseMapsCsv } from "./maps-csv.ts";
import {
  aggregateMembers,
  businessFor,
  businessRegion,
  cellDefinitions,
  contactFor,
  isClosed,
  MAPS_SOURCE,
  placeRow,
  remapDeltas,
  resolveRow,
} from "./market-map.ts";
import { recordIds, type ScrapeEntry } from "./origins.ts";
import { done, failed, waiting } from "./types.ts";

/**
 * map_cell@1 (outbound overhaul Phase 2, PLAN-outbound.md §3.3): maps ONE Market Map cell. Deterministic,
 * no model anywhere (its env holds none). It may call only the four mapping tools below: the tool
 * registry refuses any other (people finders, NeverBounce, reports, sends), and the graph compiler
 * refuses a mapping graph with any other node.
 *
 *   validate (free) → mapping budget check → start (cap as the provider's hold, idempotency key from the
 *   effect key) → poll → results → download the CSV → strict parse → place → resolve → store → aggregate
 *   → settle the real cost.
 *
 * Rule 17: `start` is effect-recorded, so a crash after it never starts a second job: re-running the
 * same task replays the recorded job id and goes on polling it.
 */
export const MAP_CELL_TOOLS = [
  "maps_scrape_validate",
  "maps_scrape_start",
  "maps_scrape_status",
  "maps_scrape_results",
] as const;

export interface MapEnv {
  storage: Storage;
  now: () => Date;
  synthetic: boolean;
  run_id: string;
  /** The registry, held only to call MAP_CELL_TOOLS (every other tool is refused for this step). */
  tools: ToolRegistry;
  task: StoredTask;
  /** Fetches the finished file from its signed link (no key travels with it). */
  download: (url: string) => Promise<string>;
  /** UK postcode → LAD; defaults to the companies we hold at that postcode. */
  ladForPostcode?: (pc: string) => Promise<string | null>;
  sleep?: (ms: number) => Promise<void>;
  mapping?: MappingConfig;
  categories?: MapsCategoriesConfig;
  offers?: OffersConfig;
  /** For the kill switches' default (global ON until Archie turns it off). */
  infra?: InfraConfig;
}

export interface MapCellOutput {
  cell_id: string;
  status: "mapped" | "dry_run";
  job_id: string | null;
  rows: number;
  kept: number;
  closed: number;
  out_of_area: number;
  unplaced: number;
  matched: number;
  contacts: number;
  addresses_dropped: number;
  signals: number;
  cells_touched: string[];
  cost_gbp: number;
}

const priceOf = (tool: string) => {
  for (const s of loadIntegrationsConfig().servers)
    for (const t of s.tools) if (t.name === tool) return t;
  throw new Error(`no tool ${tool} in integrations.json`);
};

/** The rows asked for: as many as the cap pays for at the per-row price, never above the config max. */
export function totalLimitFor(cfg: MappingConfig): number {
  const perRow = priceOf("maps_scrape_start").cost_gbp_per_call;
  return Math.max(1, Math.min(cfg.total_limit_max, Math.floor(cfg.per_cell_max_cost_gbp / perRow)));
}

/** Mapping budget (Archie: £50): a cell whose cap would take spend past it is refused before any call. */
export async function mappingBudgetLeft(storage: Storage, cfg: MappingConfig): Promise<number> {
  const used = await storage.cellRuns.budgetUsed();
  return Math.round((cfg.budget_gbp - used.spent - used.in_flight) * 1e6) / 1e6;
}

type Body<T> = { body?: T; dry_run?: boolean };

export async function mapCellNode(
  input: { cell_id: string },
  env: MapEnv,
): Promise<NodeResult<MapCellOutput>> {
  const cfg = env.mapping ?? loadMappingConfig();
  const categories = env.categories ?? loadMapsCategories();
  const offers = env.offers ?? loadOffersConfig();
  const s = env.storage;
  // Go-live (Archie, 2026-12-12): no mapping of any kind while a first load fills the companies
  // database, even with every switch off. Checked first, so nothing is read from Maps or written.
  const loading = await firstLoadInProgress(s);
  if (loading) return failed("bad_input", loading);
  const cell = await s.cells.get(input.cell_id);
  if (!cell) return failed("bad_input", `no cell ${input.cell_id}`);
  const region = cfg.regions.find(
    (r) => r.market === cell.market && r.region_code === cell.region_code,
  );
  const category = categories.categories.find((c) => c.category === cell.maps_category);
  if (!region || !category) return failed("bad_input", `${input.cell_id} isn't in the config`);
  // Phase 8 precondition (Archie, 2026-12-07): a UK cell maps only once we hold Companies House
  // companies for its borough; until then its businesses couldn't be anchored to a company.
  if (cell.market === "UK" && !((await s.cells.ukCompaniesByLad()).get(cell.region_code) ?? 0))
    return failed(
      "bad_input",
      `${WAITING_CH_DATA}: no Companies House companies held for ${cell.region_name}`,
    );
  // Kill switches (Archie, 2026-12-09: End Phase 8 turns market_map's own switch ON): no Maps call of
  // any kind, not even the free validate or a status poll, while the global or market_map switch is on.
  // A job already started stays in flight and is picked up again once the switch is turned back off.
  if (!(await externalActionsAllowed(s, env.infra ?? loadInfraConfig(), MARKET_MAP_PLAYBOOK)))
    return failed("bad_input", "kill switch on: no map calls (global or market_map)");
  const closed = await mappingClosedByPhase8End(s, cfg);
  if (closed) return failed("bad_input", closed);
  const runId = env.task.task_id;
  const ctx = {
    task: env.task,
    role: "researcher" as const,
    step_tools: [...MAP_CELL_TOOLS],
    meter: { run_id: runId, node_id: "map_cell", step_id: "map_cell" },
  };
  const call = <T>(tool: (typeof MAP_CELL_TOOLS)[number], args: Record<string, unknown>) =>
    env.tools.call(tool, args, ctx).then((r) => r.result as T & { dry_run?: boolean });

  let run = await s.cellRuns.get(runId, cell.cell_id);
  if (!run) {
    const left = await mappingBudgetLeft(s, cfg);
    if (cfg.per_cell_max_cost_gbp > left + 1e-9) {
      await s.cellRuns.start({
        run_id: runId,
        cell_id: cell.cell_id,
        max_cost_gbp: cfg.per_cell_max_cost_gbp,
        synthetic: env.synthetic,
        status: "over_budget",
        error: `£${left.toFixed(2)} of the £${cfg.budget_gbp} mapping budget left; a cell can cost £${cfg.per_cell_max_cost_gbp}`,
      });
      return failed("over_budget", `mapping budget: £${left.toFixed(2)} left`);
    }
    await s.cellRuns.start({
      run_id: runId,
      cell_id: cell.cell_id,
      max_cost_gbp: cfg.per_cell_max_cost_gbp,
      synthetic: env.synthetic,
    });
    run = await s.cellRuns.get(runId, cell.cell_id);
  }
  if (!run || run.status === "over_budget") return failed("over_budget", "mapping budget");
  // Cancelled at Phase 8's end: never resumed, whatever the switches say now.
  if (run.status === "cancelled")
    return failed("bad_input", `run ${runId} was cancelled (${run.error ?? "Phase 8 ended"})`);
  if (run.status === "done") return failed("bad_input", `run ${runId} already mapped this cell`);

  const args = {
    query: category.category,
    country: region.country,
    cities: region.cities.map((city) => ({ city, state: region.state })),
    total_limit: totalLimitFor(cfg),
  };
  // Free: confirms what MapsData would do with these arguments (and catches bad input for £0).
  await call("maps_scrape_validate", args);
  // Effect-recorded: a replay returns the first job, never a second one.
  const started = await call<Body<{ job_id: string }>>("maps_scrape_start", args);
  if (started.dry_run) {
    await s.cellRuns.update(runId, cell.cell_id, {
      status: "failed",
      error: "dry run (kill switch on): no job was started",
      finished_at: env.now().toISOString(),
    });
    return done(empty(cell.cell_id, "dry_run"));
  }
  const jobId = started.body?.job_id;
  if (!jobId) return failed("schema_drift", "start answered without a job id");
  if (run.status === "validated")
    await s.cellRuns.update(runId, cell.cell_id, { status: "started", provider_job_id: jobId });

  let job: { status: string; email_count: number | null; lead_count: number | null } | undefined;
  for (let i = 0; i < cfg.poll.max_polls; i++) {
    const st = await call<Body<NonNullable<typeof job>>>("maps_scrape_status", { job_id: jobId });
    job = st.body;
    if (!job || ["completed", "failed", "cancelled"].includes(job.status)) break;
    await (env.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms))))(cfg.poll.interval_ms);
  }
  if (!job) return failed("schema_drift", "status answered without a job");
  if (job.status === "failed" || job.status === "cancelled") {
    await settle(env, cell, runId, 0, `job ${job.status}`);
    return failed("source_down", `MapsData job ${job.status}`);
  }
  if (job.status !== "completed") {
    await s.cellRuns.update(runId, cell.cell_id, { status: "polling" });
    return waiting("event:map_job");
  }

  const link = await call<Body<{ url: string }>>("maps_scrape_results", { job_id: jobId });
  if (!link.body?.url) return failed("schema_drift", "results answered without a file link");
  const settledCost = Math.min(
    cfg.per_cell_max_cost_gbp,
    (job.email_count ?? 0) * priceOf("maps_scrape_start").cost_gbp_per_call,
  );
  let rows: MapsRow[];
  try {
    // D10: a US business may be written to at the free-mail address it publishes on its own listing.
    rows = parseMapsCsv(await env.download(link.body.url), cfg.free_mail_domains, {
      keepFreeMail: cell.market === "US",
    });
  } catch (e) {
    await settle(env, cell, runId, settledCost, (e as Error).message);
    return e instanceof MapsCsvError
      ? failed(e.failure, e.message, settledCost)
      : failed("source_down", (e as Error).message, settledCost);
  }
  const out = await ingestCellRows(env, cell, region, rows, { runId, cfg, offers, categories });
  await settle(
    env,
    cell,
    runId,
    settledCost,
    null,
    out.rows,
    rows.filter((r) => r.has_email).length,
  );
  const measurementOwn = out.measurements.get(cell.cell_id);
  if (measurementOwn)
    await s.cells.applyMeasurement({
      ...measurementOwn,
      run_cost_gbp: settledCost,
      mapped_at: env.now().toISOString(),
    });
  return done(
    {
      cell_id: cell.cell_id,
      status: "mapped",
      job_id: jobId,
      rows: out.rows,
      kept: out.kept,
      closed: out.closed,
      out_of_area: out.out_of_area,
      unplaced: out.unplaced,
      matched: out.matched,
      contacts: out.contacts,
      addresses_dropped: out.addresses_dropped,
      signals: out.signals,
      cells_touched: [...out.measurements.keys()].sort(),
      cost_gbp: settledCost,
    },
    settledCost,
  );
}

const empty = (cell_id: string, status: MapCellOutput["status"]): MapCellOutput => ({
  cell_id,
  status,
  job_id: null,
  rows: 0,
  kept: 0,
  closed: 0,
  out_of_area: 0,
  unplaced: 0,
  matched: 0,
  contacts: 0,
  addresses_dropped: 0,
  signals: 0,
  cells_touched: [],
  cost_gbp: 0,
});

/**
 * Settles the job's real cost: MapsData holds the cap's worth of rows and charges per row with an email.
 * The hold went on the cost ledger when `start` ran; an adjustment brings the ledger to the real charge.
 */
async function settle(
  env: MapEnv,
  cell: StoredCell,
  runId: string,
  cost: number,
  error: string | null,
  rows = 0,
  withEmail = 0,
) {
  const s = env.storage;
  const events = await s.costEvents.forRun(runId);
  const held = events
    .filter((e) => e.unit === "call:maps_scrape_start" && !e.dry_run)
    .reduce((t, e) => t + e.amount_gbp, 0);
  const at = env.now().toISOString();
  if (held - cost > 1e-9)
    await s.costEvents.add({
      event_id: `settle:${runId}:${cell.cell_id}`,
      at,
      run_id: runId,
      graph_id: null,
      graph_version: null,
      node_id: "map_cell",
      task_id: env.task.task_id,
      opportunity_id: null,
      revenue_path: env.task.revenue_path,
      shape_fingerprint: null,
      mode: "live",
      category: "tool",
      unit: "adjustment",
      quantity: 1,
      unit_price_gbp: 0,
      amount_gbp: Math.round((cost - held) * 1e6) / 1e6,
      price_table_version: loadModelsConfig().price_table_version,
      synthetic: env.synthetic,
      dry_run: false,
      playbook: env.task.playbook,
      step_id: "map_cell",
      agent: agentForPlaybook(loadAgentsConfig(), env.task.playbook)?.id ?? null,
      provider: "treg",
    });
  await s.cellRuns.update(runId, cell.cell_id, {
    status: error ? "failed" : "done",
    cost_gbp: cost,
    rows,
    with_email: withEmail,
    error,
    finished_at: at,
  });
}

/**
 * Places, resolves and stores one file's rows, then re-measures every cell they landed in. A row in a
 * region outside the pilot is dropped (counted); a row with no postcode/ZIP match stays in the queried
 * cell, flagged `queried`.
 */
export async function ingestCellRows(
  env: Pick<MapEnv, "storage" | "now" | "synthetic" | "ladForPostcode">,
  cell: StoredCell,
  region: MappingRegion,
  rows: MapsRow[],
  o: {
    runId: string;
    cfg: MappingConfig;
    offers: OffersConfig;
    categories: MapsCategoriesConfig;
  },
) {
  const s = env.storage;
  const at = env.now().toISOString();
  const regions = new Map(
    o.cfg.regions.filter((r) => r.market === region.market).map((r) => [r.region_code, r]),
  );
  const ladFor = env.ladForPostcode ?? ((pc: string) => s.cells.ladForPostcode(pc));
  const stats = {
    rows: rows.length,
    kept: 0,
    closed: 0,
    out_of_area: 0,
    unplaced: 0,
    matched: 0,
    contacts: 0,
    addresses_dropped: 0,
    signals: 0,
  };
  const byCell = new Map<string, Map<string, CellMember>>();
  const businesses = new Map<string, ReturnType<typeof businessFor>>();
  const contacts: NonNullable<Awaited<ReturnType<typeof contactFor>>>[] = [];
  const origins: BusinessOrigin[] = [];
  const quarantined: Parameters<Storage["quarantine"]["add"]>[0][] = [];
  const ids: { business_id: string; domain: string | null; place: string | null }[] = [];
  for (const row of rows) {
    if (isClosed(row.business_status)) {
      stats.closed++;
      continue;
    }
    const place = await placeRow(row, region, { ladForPostcode: ladFor });
    const target = place.region_code ? regions.get(place.region_code) : region;
    if (!target) {
      stats.out_of_area++;
      continue;
    }
    if (!place.region_code) stats.unplaced++;
    const cellId = cellIdFor(target.market, target.region_code, cell.maps_category);
    const { business_id, registry_match, candidates } = await resolveRow(s, row, target.market);
    const members = byCell.get(cellId) ?? new Map<string, CellMember>();
    byCell.set(cellId, members);
    if (members.has(business_id)) continue; // one listing per business per cell (first row wins)
    stats.kept++;
    if (registry_match) stats.matched++;
    const bizRegion = businessRegion(target);
    const contact = await contactFor(business_id, row, {
      market: target.market,
      region: bizRegion,
      registry_match,
      at,
      synthetic: env.synthetic,
    });
    if (contact) {
      contacts.push(contact);
      stats.contacts++;
    } else if (row.email) stats.addresses_dropped++;
    members.set(business_id, {
      cell_id: cellId,
      business_id,
      market: target.market,
      placed_by: place.placed_by,
      registry_match,
      recipient_type: registry_match ? "corporate" : "unknown",
      rating: row.rating,
      review_count: row.review_count,
      has_website: row.has_website,
      domain: row.domain,
      has_email: row.has_email,
      free_mail: row.free_mail,
      claimed: row.claimed,
      business_status: row.business_status,
      first_run_id: o.runId,
      last_run_id: o.runId,
      first_seen_at: at,
      last_seen_at: at,
      synthetic: env.synthetic,
    });
    if (!businesses.has(business_id) && !(await s.vault.businesses.get(business_id))) {
      businesses.set(business_id, businessFor(business_id, row, target.market, bizRegion, o.runId));
      if (candidates.length)
        quarantined.push({
          source: MAPS_SOURCE,
          raw_ref: `local:${row.cid ?? row.name}`,
          record: {
            name: row.name,
            postcode: row.postal_code,
            provisional_business_id: business_id,
          },
          candidates,
          reason: "two or more close candidates and no shared hard id",
        });
    }
    ids.push({
      business_id,
      domain: row.domain?.toLowerCase().replace(/^www\./, "") ?? null,
      place: row.cid ? `cid:${row.cid}` : null,
    });
    origins.push({
      business_id,
      origin: "local",
      source_id: MAPS_SOURCE,
      first_seen_at: at,
      run_id: o.runId,
      synthetic: env.synthetic,
    });
  }
  await s.vault.businesses.putMany([...businesses.values()]);
  // The shared dedupe keys (only where no other business holds them), and close calls for adjudication.
  for (const x of ids) await recordIds(s, x.business_id, x, MAPS_SOURCE, at);
  for (const q of quarantined) await s.quarantine.add(q);
  const measurements = new Map<string, Parameters<Storage["cells"]["applyMeasurement"]>[0]>();
  for (const [cellId, members] of byCell) {
    const prior = new Map((await s.cellMembers.forCell(cellId)).map((m) => [m.business_id, m]));
    const firstMapping = !(await s.cellRuns.forCell(cellId)).some((r) => r.status === "done");
    // Keep the first sighting of a business already in the cell.
    const fresh = [...members.values()].map((m) => {
      const p = prior.get(m.business_id);
      return p ? { ...m, first_run_id: p.first_run_id, first_seen_at: p.first_seen_at } : m;
    });
    await s.cellMembers.upsertMany(fresh);
    const r = regions.get(cellId.split(":")[1] as string);
    const deltas = remapDeltas(prior, fresh, {
      firstMapping,
      run_id: o.runId,
      at,
      region: r ? businessRegion(r) : null,
      signals: o.cfg.signals,
      synthetic: env.synthetic,
    });
    await s.vault.signals.putMany(deltas);
    stats.signals += deltas.length;
    const target = (await s.cells.get(cellId)) as StoredCell | null;
    if (!target) continue;
    // The cell's current members: this run's for the cell mapped; for a cell that only received
    // rows from a neighbour's file, everyone it holds (it has no run of its own to compare with).
    const current = cellId === cell.cell_id ? fresh : await s.cellMembers.forCell(cellId);
    const m = aggregateMembers(current, target.market, o.offers, o.cfg.signals);
    const measurement = {
      cell_id: cellId,
      ...m,
      mapped_at: target.mapped_at ?? at,
      run_cost_gbp: 0,
      source_ids: [MAPS_SOURCE],
      run_id: o.runId,
      synthetic: env.synthetic,
    };
    measurements.set(cellId, measurement);
    // Neighbouring cells get their counts now; the mapped cell's are written with its settled cost.
    if (cellId !== cell.cell_id)
      await s.cells.applyMeasurement({ ...measurement, mapped_at: target.mapped_at ?? "" });
  }
  await s.contacts.putMany(contacts);
  await s.vault.origins.addMany(origins);
  return { ...stats, measurements };
}

export interface MarketMapDeps {
  storage: Storage;
  tools: ToolRegistry;
  download: (url: string) => Promise<string>;
  now?: () => Date;
  synthetic?: boolean;
  ladForPostcode?: (pc: string) => Promise<string | null>;
  sleep?: (ms: number) => Promise<void>;
  mapping?: MappingConfig;
  categories?: MapsCategoriesConfig;
  offers?: OffersConfig;
}

/** The mapping playbook label every map_cell task carries (caps and kill switches are per playbook). */
export const MARKET_MAP_PLAYBOOK = "market_map";

/** The map_cell task for a cell in its current re-map window (the same task on every resume). */
export async function mapCellTask(
  storage: Storage,
  cellId: string,
  cfg: MappingConfig,
  now: Date,
  synthetic: boolean,
): Promise<StoredTask> {
  const window = Math.floor(now.getTime() / (cfg.remap_days * 86_400_000));
  return insertTaskWithTicket(storage, {
    task_id: crypto.randomUUID(),
    idempotency_key: `map_cell:${cellId}:${window}`,
    playbook: MARKET_MAP_PLAYBOOK,
    playbook_version: 1,
    revenue_path: "sme_outreach",
    source_ref: `cell:${cellId}`,
    lane: "paid_own_use",
    autonomy: "L0",
    status: "running",
    budget_gbp: cfg.per_cell_max_cost_gbp,
    revenue_gbp: 0,
    cost_gbp: 0,
    priority: "internal",
    synthetic,
  });
}

/**
 * The mapper job (cron + queue): defines the pilot cells, then maps the due ones in priority order
 * (a job still running first, then never-mapped cells with the most registered businesses, then the
 * stalest), and stops at the mapping budget.
 */
/** Outbound Phase 8's id in the phase-ended controls (phase8.ts exports it as PHASE8). */
export const PHASE8_ID = "outbound_8";

/**
 * After Phase 8's end is recorded, the current mapping config (its phase8 block) maps nothing more: new
 * mapping only runs from a newly approved plan, which replaces that block (Archie, 2026-12-09). Returns
 * why mapping is refused, or null. Switching market_map back on doesn't change this.
 */
export async function mappingClosedByPhase8End(
  storage: Storage,
  mapping: MappingConfig,
): Promise<string | null> {
  if (!mapping.phase8 || !(await phaseEnded(storage, PHASE8_ID))) return null;
  return "Phase 8 ended: no new mapping until a newly approved plan replaces the Phase 8 mapping config";
}

/** The card's words for a UK cell held back until its borough has Companies House data. */
export const WAITING_CH_DATA = "waiting for CH data";

export async function runMarketMap(
  d: MarketMapDeps,
  o: {
    maxCells?: number;
    /** Map only these cells (Phase 8: the 33 approved standing cells). */
    only?: string[];
    /**
     * Outbound Phase 4 (PLAN-outbound.md §4.4): the local scrape list (localScrapeList). A listed
     * cell's boost ranks it first; `due_now` maps it even if it isn't stale yet.
     */
    scrape?: ScrapeEntry[];
  } = {},
): Promise<{
  mapped: string[];
  waiting: string[];
  /** UK cells due but held: no Companies House companies for the borough yet. */
  waiting_ch_data: string[];
  failed: { cell_id: string; failure: string }[];
  stopped: string | null;
}> {
  const cfg = d.mapping ?? loadMappingConfig();
  const categories = d.categories ?? loadMapsCategories();
  const now = d.now ?? (() => new Date());
  // Go-live (Archie, 2026-12-12): a first load in progress stops mapping before it writes anything.
  const loading = await firstLoadInProgress(d.storage);
  if (loading)
    return { mapped: [], waiting: [], waiting_ch_data: [], failed: [], stopped: loading };
  const closed = await mappingClosedByPhase8End(d.storage, cfg);
  if (closed) return { mapped: [], waiting: [], waiting_ch_data: [], failed: [], stopped: closed };
  await d.storage.cells.define(cellDefinitions(cfg, categories));
  const cells = await d.storage.cells.list({ includeSynthetic: true });
  const stale = now().getTime() - cfg.remap_days * 86_400_000;
  const inFlight = new Set<string>();
  for (const c of cells) {
    const latest = (await d.storage.cellRuns.forCell(c.cell_id))[0];
    if (latest && (latest.status === "started" || latest.status === "polling"))
      inFlight.add(c.cell_id);
  }
  const listed = new Map((o.scrape ?? []).map((e) => [e.cell_id, e]));
  const boost = (id: string) => listed.get(id)?.boost ?? 0;
  const only = o.only ? new Set(o.only) : null;
  const chByLad = await d.storage.cells.ukCompaniesByLad();
  const heldUk = (c: { market: string; region_code: string }) =>
    c.market === "UK" && !(chByLad.get(c.region_code) ?? 0);
  const waitingCh: string[] = [];
  const due = cells
    .filter((c) => !only || only.has(c.cell_id))
    .filter(
      (c) =>
        inFlight.has(c.cell_id) ||
        !c.mapped_at ||
        Date.parse(c.mapped_at) < stale ||
        listed.get(c.cell_id)?.due_now === true,
    )
    .sort(
      (a, b) =>
        Number(inFlight.has(b.cell_id)) - Number(inFlight.has(a.cell_id)) ||
        boost(b.cell_id) - boost(a.cell_id) ||
        Number(!b.mapped_at) - Number(!a.mapped_at) ||
        b.priority - a.priority ||
        (a.mapped_at ?? "").localeCompare(b.mapped_at ?? "") ||
        a.cell_id.localeCompare(b.cell_id),
    )
    // Held UK cells are skipped before the slots are filled, so US cells can run first.
    .filter((c) => {
      if (!heldUk(c)) return true;
      waitingCh.push(c.cell_id);
      return false;
    })
    .slice(0, o.maxCells ?? 5);
  const out = {
    mapped: [] as string[],
    waiting: [] as string[],
    waiting_ch_data: waitingCh,
    failed: [] as { cell_id: string; failure: string }[],
    stopped: null as string | null,
  };
  for (const c of due) {
    const task = await mapCellTask(d.storage, c.cell_id, cfg, now(), d.synthetic ?? false);
    const r = await mapCellNode(
      { cell_id: c.cell_id },
      {
        storage: d.storage,
        now,
        synthetic: d.synthetic ?? false,
        run_id: task.task_id,
        tools: d.tools,
        task,
        download: d.download,
        ...(d.ladForPostcode ? { ladForPostcode: d.ladForPostcode } : {}),
        ...(d.sleep ? { sleep: d.sleep } : {}),
        mapping: cfg,
        categories,
        ...(d.offers ? { offers: d.offers } : {}),
      },
    );
    if (r.status === "done") {
      out.mapped.push(c.cell_id);
      await d.storage.tasks.update(task.task_id, { status: "done" });
    } else if (r.status === "waiting") out.waiting.push(c.cell_id);
    else {
      out.failed.push({ cell_id: c.cell_id, failure: r.failure });
      if (r.failure === "over_budget") {
        out.stopped = r.detail;
        break;
      }
    }
  }
  return out;
}

/** Production download: https only, size-capped, no key. */
export async function httpDownload(url: string, maxBytes = 20 * 1024 * 1024): Promise<string> {
  if (!/^https:\/\//.test(url)) throw new Error("file link isn't https");
  const res = await fetch(url, { signal: AbortSignal.timeout(60_000) });
  if (!res.ok) throw new Error(`file download: HTTP ${res.status}`);
  const text = await res.text();
  if (text.length > maxBytes) throw new Error("file over the size cap");
  return text;
}
