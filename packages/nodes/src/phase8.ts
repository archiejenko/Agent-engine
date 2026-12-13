import {
  type InfraConfig,
  type IntegrationsConfig,
  loadInfraConfig,
  loadIntegrationsConfig,
  loadMappingConfig,
  loadMapsCategories,
  loadOriginsConfig,
  type MappingConfig,
  type MapsCategoriesConfig,
  type OriginsConfig,
} from "@ae/config";
import { cellIdFor, type Market } from "@ae/contracts";
import {
  type DecisionDeps,
  endPhase,
  K,
  openRequest,
  phaseEnded,
  setKillSwitch,
  spendTier,
} from "@ae/infra";
import type { Storage } from "@ae/storage";
import { MARKET_MAP_PLAYBOOK, PHASE8_ID, WAITING_CH_DATA } from "./map-cell.ts";
import { cellDefinitions } from "./market-map.ts";

/**
 * Outbound Phase 8 preflight (Archie's approval with changes, 2026-12-07). Mapping spends money only
 * when every required check passes, and then only for the approved standing cells. The same function
 * feeds the map_cells job (which refuses to spend on a fail) and the Map page's preflight panel, so what
 * Archie sees is exactly what the job checks.
 */
export const PHASE8 = PHASE8_ID;

export type Phase8CellStatus = "mapped" | "in_flight" | "ready" | "waiting_ch_data" | "missing";

export interface Phase8Check {
  id: string;
  label: string;
  pass: boolean;
  /** Required checks block mapping; the rest are shown only. */
  required: boolean;
  detail: string;
}

export interface Phase8Cell {
  /** Standing list order is the approved priority order. */
  rank: number;
  cell_id: string;
  market: Market;
  region_code: string;
  region_name: string;
  maps_category: string;
  status: Phase8CellStatus;
  /** The card's words for the status ("waiting for CH data" for a held UK cell). */
  label: string;
  /** UK only: Companies House companies we hold for the borough (the precondition is > 0). */
  ch_companies: number | null;
  registry_count: number | null;
  max_cost_gbp: number;
}

export interface Phase8Preflight {
  /** False when there's no phase8 block or Phase 8's end is recorded: the job maps as before. */
  active: boolean;
  /** Every required check passes. */
  pass: boolean;
  checks: Phase8Check[];
  cells: Phase8Cell[];
  /** Cells that may map now (standing, not mapped, not held). */
  ready: string[];
  budget: { approved_gbp: number; configured_gbp: number; per_cell_gbp: number };
  tier: {
    playbook: string;
    current: string;
    temporary: string;
    reverts_to: string;
    /** When the current tier reverts by itself, if it's a temporary raise. */
    expiry: { until_phase: string; by_date: string } | null;
  };
}

export interface Phase8Deps {
  storage: Storage;
  now: Date;
  infra?: InfraConfig;
  mapping?: MappingConfig;
  origins?: OriginsConfig;
  categories?: MapsCategoriesConfig;
  integrations?: IntegrationsConfig;
}

const LABELS: Record<Phase8CellStatus, string> = {
  mapped: "mapped",
  in_flight: "mapping",
  ready: "ready",
  waiting_ch_data: WAITING_CH_DATA,
  missing: "not a configured cell",
};

/** The standing list resolved to cell ids, in the approved order. */
export function standingCells(
  origins: OriginsConfig,
  mapping: MappingConfig,
  categories: MapsCategoriesConfig,
): { cell_id: string | null; maps_category: string; region_code: string }[] {
  const defs = new Map(
    cellDefinitions(mapping, categories).map((d) => [
      `${d.maps_category.toLowerCase()}|${d.region_code}`,
      d,
    ]),
  );
  return origins.local_lists.standing.map((s) => {
    const d = defs.get(`${s.maps_category.toLowerCase()}|${s.region_code}`);
    return {
      cell_id: d ? cellIdFor(d.market, d.region_code, d.maps_category) : null,
      maps_category: s.maps_category,
      region_code: s.region_code,
    };
  });
}

export async function phase8Preflight(d: Phase8Deps): Promise<Phase8Preflight> {
  const s = d.storage;
  const infra = d.infra ?? loadInfraConfig();
  const mapping = d.mapping ?? loadMappingConfig();
  const origins = d.origins ?? loadOriginsConfig();
  const categories = d.categories ?? loadMapsCategories();
  const integrations = d.integrations ?? loadIntegrationsConfig();
  const p8 = mapping.phase8;
  const tierPlaybook = p8?.tier.playbook ?? MARKET_MAP_PLAYBOOK;
  const expiry = await s.controls.get<{ until_phase: string; by_date: string }>(
    K.spendTierExpiry(tierPlaybook),
  );
  const tier = {
    playbook: tierPlaybook,
    current: await spendTier(s, tierPlaybook, d.now),
    temporary: p8?.tier.tier ?? "S0",
    reverts_to: p8?.tier.reverts_to ?? "S0",
    expiry,
  };
  const budget = {
    approved_gbp: p8?.budget_gbp ?? mapping.budget_gbp,
    configured_gbp: mapping.budget_gbp,
    per_cell_gbp: mapping.per_cell_max_cost_gbp,
  };
  const active = Boolean(p8) && !(await phaseEnded(s, PHASE8));

  await s.cells.define(cellDefinitions(mapping, categories));
  const stored = new Map(
    (await s.cells.list({ includeSynthetic: true })).map((c) => [c.cell_id, c]),
  );
  const chByLad = await s.cells.ukCompaniesByLad();
  const standing = standingCells(origins, mapping, categories);
  const cells: Phase8Cell[] = [];
  for (const [i, st] of standing.entries()) {
    const c = st.cell_id ? stored.get(st.cell_id) : undefined;
    let status: Phase8CellStatus;
    let ch: number | null = null;
    if (!c) status = "missing";
    else {
      if (c.market === "UK") ch = chByLad.get(c.region_code) ?? 0;
      const latest = (await s.cellRuns.forCell(c.cell_id))[0];
      if (latest && (latest.status === "started" || latest.status === "polling"))
        status = "in_flight";
      else if (c.mapped_at) status = "mapped";
      else if (c.market === "UK" && !ch) status = "waiting_ch_data";
      else status = "ready";
    }
    cells.push({
      rank: i + 1,
      cell_id: st.cell_id ?? `?:${st.region_code}:${st.maps_category}`,
      market: (c?.market ?? (/^E\d{8}$/.test(st.region_code) ? "UK" : "US")) as Market,
      region_code: st.region_code,
      region_name: c?.region_name ?? st.region_code,
      maps_category: st.maps_category,
      status,
      label: LABELS[status],
      ch_companies: ch,
      registry_count: c?.registry_count ?? null,
      max_cost_gbp: mapping.per_cell_max_cost_gbp,
    });
  }

  const checks: Phase8Check[] = [];
  const add = (id: string, label: string, pass: boolean, detail: string, required = true) =>
    checks.push({ id, label, pass, required, detail });
  const missing = cells.filter((c) => c.status === "missing");
  add(
    "standing_list",
    `The ${p8?.standing_cells ?? "approved"} approved standing cells are configured`,
    Boolean(p8) && standing.length === p8?.standing_cells && missing.length === 0,
    missing.length
      ? `not configured: ${missing.map((c) => `${c.maps_category} ${c.region_code}`).join(", ")}`
      : `${standing.length} cells`,
  );
  add(
    "budget",
    `Mapping budget is the approved £${budget.approved_gbp.toFixed(2)}`,
    Boolean(p8) &&
      Math.abs(budget.configured_gbp - budget.approved_gbp) < 1e-9 &&
      budget.per_cell_gbp * standing.length <= budget.approved_gbp + 1e-9,
    `configured £${budget.configured_gbp.toFixed(2)}; ${standing.length} cells × £${budget.per_cell_gbp.toFixed(2)} = £${(standing.length * budget.per_cell_gbp).toFixed(2)}`,
  );
  for (const k of p8?.required_keys ?? []) {
    const row = await s.keyRegistry.get(k);
    const ok = row?.status === "set" || row?.status === "ok";
    add(`key:${k}`, `${k} saved (Controls → Keys)`, ok, row ? `status ${row.status}` : "not saved");
  }
  for (const src of p8?.required_sources ?? []) {
    const ok = Boolean((await s.vault.sources.get(src))?.connected);
    add(`source:${src}`, `Source ${src} connected`, ok, ok ? "connected" : "not connected");
  }
  const tools = new Map(integrations.servers.flatMap((sv) => sv.tools.map((t) => [t.name, t])));
  const unpinned = (p8?.pinned_tools ?? []).filter((n) => !tools.get(n)?.schema_sha256);
  add(
    "pins",
    "Maps tools pinned (pnpm integrations:pin)",
    Boolean(p8) && unpinned.length === 0,
    unpinned.length ? `not pinned: ${unpinned.join(", ")}` : "all pinned",
  );
  const globalOn = (await s.controls.get<boolean>(K.global)) ?? infra.kill_switch_default_on;
  add(
    "global_switch",
    "Global switch off (Controls)",
    !globalOn,
    globalOn ? "on: nothing external runs" : "off",
  );
  const own = async (pb: string) => (await s.controls.get<boolean>(K.playbook(pb))) ?? false;
  const mapOwn = await own(MARKET_MAP_PLAYBOOK);
  add(
    `switch:${MARKET_MAP_PLAYBOOK}`,
    `${MARKET_MAP_PLAYBOOK} own switch off`,
    !mapOwn,
    mapOwn ? "on" : "off",
  );
  for (const pb of p8?.stopped_playbooks ?? []) {
    const on = await own(pb);
    add(`stopped:${pb}`, `${pb} own switch ON (only market_map may run)`, on, on ? "on" : "off");
  }
  const anyReady = cells.some((c) => c.status === "ready" || c.status === "in_flight");
  add(
    "cells_ready",
    "At least one cell can map now (UK cells wait for CH data; US cells may run first)",
    anyReady || cells.every((c) => c.status === "mapped"),
    `${cells.filter((c) => c.status === "ready").length} ready, ${cells.filter((c) => c.status === "waiting_ch_data").length} ${WAITING_CH_DATA}, ${cells.filter((c) => c.status === "mapped").length} mapped`,
    false,
  );

  return {
    active,
    pass: active && checks.every((c) => !c.required || c.pass),
    checks,
    cells,
    ready: cells
      .filter((c) => c.status === "ready" || c.status === "in_flight")
      .map((c) => c.cell_id),
    budget,
    tier,
  };
}

/**
 * Opens the temporary-tier card once (Archie, 2026-12-07: market_map's daily cap to S2, £20 since 2026-12-13, for Phase 8
 * only). It changes nothing by itself: the raise needs Archie's recorded "raise" (rule 14), the safe
 * default is "keep", and a marker stops it reopening every tick after he decides.
 */
export async function openPhase8TierCard(
  d: DecisionDeps & { mapping?: MappingConfig },
): Promise<string | null> {
  const p8 = (d.mapping ?? loadMappingConfig()).phase8;
  if (!p8 || (await phaseEnded(d.storage, PHASE8))) return null;
  const marker = `phase8:tier_card:${p8.tier.playbook}`;
  if (await d.storage.controls.get(marker)) return null;
  const caps = d.cfg.caps;
  const x = await openRequest(d, {
    type: "spend_tier",
    source_ref: `spend_tier:${p8.tier.playbook}:${p8.tier.tier}`,
    summary: `Phase 8 only: raise ${p8.tier.playbook}'s daily cap to £${caps.spend_tiers[p8.tier.tier]} (${p8.tier.tier}); back to £${caps.per_playbook_per_day_gbp[p8.tier.playbook] ?? caps.per_playbook_per_day_gbp.default} (S0) when Phase 8 ends. The £${caps.global_per_day_gbp} global daily cap is unchanged.`,
    option: "raise",
    options: [
      {
        key: "raise",
        label: `Raise to ${p8.tier.tier} for Phase 8`,
        effect: `reverts to S0 when Phase 8's end is recorded, or after ${p8.tier.backstop_days} days at the latest`,
      },
      { key: "keep", label: "Keep S0", effect: "mapping stays at the S0 daily cap" },
    ],
    context: { temporary: { until_phase: PHASE8, backstop_days: p8.tier.backstop_days } },
  });
  await d.storage.controls.set(marker, { decision_id: x.id }, "phase8");
  return x.id;
}

/** Gate A's figure (Archie, 2026-12-07): the cap a US contact lookup may spend, per business. */
export const US_CONTACT_CAP = { calls: 3, gbp: 0.12, per_call_gbp: 0.04 } as const;

export interface UsContactCost {
  /** US businesses with at least one live contacts_find call in the window. */
  businesses: number;
  calls: number;
  cost_gbp: number;
  /** The actual average per US business looked up (null when none were). */
  avg_gbp_per_business: number | null;
  max_gbp_per_business: number;
  max_calls_per_business: number;
  /** Businesses over 3 calls or £0.12 (should always be empty: the node and registry cap them). */
  over_cap: string[];
}

/**
 * The actual average cost per US business of contacts_find (people search + email find), from the
 * cost ledger: live, non-synthetic, non-dry-run tool calls by node contacts_find whose business is a US
 * id. Computed in code from recorded events, never estimated.
 */
export async function usContactCost(
  storage: Storage,
  o: { from: string; to: string },
): Promise<UsContactCost> {
  const per = new Map<string, { calls: number; gbp: number }>();
  for (const e of await storage.costEvents.range({ from: o.from, to: o.to, modes: ["live"] })) {
    if (e.node_id !== "contacts_find" || e.dry_run || e.synthetic) continue;
    const id = e.business_id ?? "";
    if (!id.startsWith("us-")) continue;
    const p = per.get(id) ?? { calls: 0, gbp: 0 };
    p.calls += e.quantity;
    p.gbp += e.amount_gbp;
    per.set(id, p);
  }
  const rows = [...per.entries()];
  const cost = rows.reduce((t, [, p]) => t + p.gbp, 0);
  const calls = rows.reduce((t, [, p]) => t + p.calls, 0);
  return {
    businesses: rows.length,
    calls,
    cost_gbp: cost,
    avg_gbp_per_business: rows.length ? cost / rows.length : null,
    max_gbp_per_business: rows.reduce((m, [, p]) => Math.max(m, p.gbp), 0),
    max_calls_per_business: rows.reduce((m, [, p]) => Math.max(m, p.calls), 0),
    over_cap: rows
      .filter(([, p]) => p.calls > US_CONTACT_CAP.calls || p.gbp > US_CONTACT_CAP.gbp + 1e-9)
      .map(([id]) => id)
      .sort(),
  };
}

/** The error recorded on a mapping run cancelled by End Phase 8. */
export const CANCELLED_AT_PHASE8_END = "cancelled: Phase 8 ended (never resumed)";

/**
 * "End Phase 8" (Archie, 2026-12-09). In one unit of work (one core batch):
 * - turns market_map's own kill switch ON;
 * - cancels every mapping run still in flight (recorded as cancelled; its rows, cost and provider job id
 *   are kept) and its task. A cancelled run is never resumed, whatever the switch says later;
 * - records Phase 8's end. After it, map_cell and runMarketMap refuse new mapping: new mapping only runs
 *   from a newly approved plan (a new mapping config Archie signs in place of the phase8 block).
 * The temporary S2 tier reverts to S0 on its next read. No provider is called (no cancel request either:
 * that would be a map call); a cancelled run's budget counts at its full cap.
 */
export async function endPhase8(
  storage: Storage,
  by: string,
  at: string,
): Promise<{ ended: true; already: boolean; cancelled: string[] }> {
  const runs = await storage.cellRuns.inFlight();
  const cancelled = runs.map((r) => `${r.run_id}:${r.cell_id}`);
  const already = await phaseEnded(storage, PHASE8);
  await storage.unit(async (s) => {
    await setKillSwitch(s, { playbook: MARKET_MAP_PLAYBOOK }, true, `${by} (End Phase 8)`);
    for (const r of runs) {
      await s.cellRuns.cancel(r.run_id, r.cell_id, CANCELLED_AT_PHASE8_END, at);
      await s.tasks.update(r.run_id, { status: "cancelled", error: CANCELLED_AT_PHASE8_END });
    }
    if (!already) await endPhase(s, PHASE8, by, at);
  });
  return { ended: true, already, cancelled };
}
