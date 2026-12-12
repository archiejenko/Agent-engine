import {
  loadMappingConfig,
  loadModelsConfig,
  loadOffersConfig,
  type MappingConfig,
} from "@ae/config";
import type { OfferId, OffersConfig } from "@ae/contracts";
import type { CellRun, Storage, StoredCell } from "@ae/storage";
import { mappingBudgetLeft } from "./map-cell.ts";
import { type Burn, computeBurn, expectedMargins } from "./market-map.ts";

/**
 * The Market Map views (outbound Phase 2, PLAN-outbound.md §3.5): every figure computed here, in code,
 * from stored rows; the dashboard only formats. Expected margins are ASSUMED (rule 23) until outcomes
 * exist and say so on every row.
 */

export interface MapCellSummary {
  cell_id: string;
  market: "UK" | "US";
  region_code: string;
  region_name: string;
  maps_category: string;
  registry_count: number | null;
  registry_source: string | null;
  treg_rows: number | null;
  treg_with_email: number | null;
  coverage: number | null;
  no_website_share: number | null;
  low_rating_share: number | null;
  ch_match_rate: number | null;
  offer_fit: Partial<Record<OfferId, number>>;
  best_offer: { offer_id: OfferId; margin_gbp: number; assumed: boolean } | null;
  mapped_at: string | null;
  cost_gbp: number;
  priority: number;
  /** Businesses allocated to a campaign (lead burn). */
  allocated: number;
  /**
   * Heatmap colour strengths, 0–1, computed here: per offer, expected margin against the best cell's;
   * per signal, its share of the cell; burn, allocated businesses against Maps rows.
   */
  heat: {
    offer: Partial<Record<OfferId, number>>;
    no_website: number;
    low_rating: number;
    burn: number;
  };
}

export interface MapView {
  cells: MapCellSummary[];
  regions: { market: "UK" | "US"; region_code: string; region_name: string }[];
  categories: string[];
  offers: { offer_id: OfferId; label: string; ready: boolean }[];
  budget: { budget_gbp: number; spent_gbp: number; in_flight_gbp: number; left_gbp: number };
  mapped_cells: number;
  assumed: boolean;
}

const share = (c: StoredCell, k: string) => {
  const d = (c.densities as Record<string, { share: number; n: number }>)[k];
  return c.treg_rows && d ? d.share : null;
};

function summary(
  c: StoredCell,
  offers: OffersConfig,
  cfg: MappingConfig,
  allocated = 0,
  bestMargin: Partial<Record<OfferId, number>> = {},
): MapCellSummary {
  const margins = c.mapped_at ? expectedMargins(c, offers, cfg.expected_margin) : [];
  const best = margins
    .filter((m) => m.margin_gbp > 0)
    .sort((a, b) => b.margin_gbp - a.margin_gbp || a.offer_id.localeCompare(b.offer_id))[0];
  return {
    cell_id: c.cell_id,
    market: c.market,
    region_code: c.region_code,
    region_name: c.region_name,
    maps_category: c.maps_category,
    registry_count: c.registry_count,
    registry_source: c.registry_source,
    treg_rows: c.mapped_at ? c.treg_rows : null,
    treg_with_email: c.mapped_at ? c.treg_with_email : null,
    coverage: c.coverage,
    no_website_share: share(c, "no_website"),
    low_rating_share: share(c, "rating_lt_4"),
    ch_match_rate: c.ch_match_rate,
    offer_fit: c.offer_fit,
    best_offer: best
      ? { offer_id: best.offer_id, margin_gbp: best.margin_gbp, assumed: best.assumed }
      : null,
    mapped_at: c.mapped_at,
    cost_gbp: c.cost_gbp,
    priority: c.priority,
    allocated,
    heat: {
      offer: Object.fromEntries(
        margins.map((m) => {
          const top = bestMargin[m.offer_id] ?? 0;
          return [m.offer_id, top > 0 ? round2(m.margin_gbp / top) : 0];
        }),
      ),
      no_website: share(c, "no_website") ?? 0,
      low_rating: share(c, "rating_lt_4") ?? 0,
      burn: c.treg_rows > 0 ? Math.min(1, round2(allocated / c.treg_rows)) : 0,
    },
  };
}

const round2 = (n: number) => Math.round(n * 100) / 100;

export async function mapView(
  storage: Storage,
  o: { market?: "UK" | "US"; includeSynthetic?: boolean } = {},
): Promise<MapView> {
  const cfg = loadMappingConfig();
  const offers = loadOffersConfig();
  const cells = await storage.cells.list({
    ...(o.market ? { market: o.market } : {}),
    includeSynthetic: o.includeSynthetic ?? false,
  });
  const used = await storage.cellRuns.budgetUsed();
  const allocated = await storage.burn.allocatedByCell(o.includeSynthetic ?? false);
  // The best expected margin per offer across mapped cells: the heat scale's top.
  const best: Partial<Record<OfferId, number>> = {};
  for (const c of cells.filter((x) => x.mapped_at))
    for (const m of expectedMargins(c, offers, cfg.expected_margin))
      best[m.offer_id] = Math.max(best[m.offer_id] ?? 0, m.margin_gbp);
  const regions = new Map<string, MapView["regions"][number]>();
  for (const c of cells)
    regions.set(c.region_code, {
      market: c.market,
      region_code: c.region_code,
      region_name: c.region_name,
    });
  return {
    cells: cells.map((c) => summary(c, offers, cfg, allocated.get(c.cell_id) ?? 0, best)),
    regions: [...regions.values()],
    categories: [...new Set(cells.map((c) => c.maps_category))].sort(),
    offers: offers.offers.map((x) => ({
      offer_id: x.offer_id,
      label: x.name,
      ready: x.fulfilment_ready,
    })),
    budget: {
      budget_gbp: cfg.budget_gbp,
      spent_gbp: round(used.spent),
      in_flight_gbp: round(used.in_flight),
      left_gbp: await mappingBudgetLeft(storage, cfg),
    },
    mapped_cells: cells.filter((c) => c.mapped_at).length,
    assumed: cfg.expected_margin.assumed,
  };
}

export interface CellDetail {
  cell: MapCellSummary & {
    registry_as_of: string | null;
    densities: StoredCell["densities"];
    corporate_share: number | null;
    sole_trader_share: number | null;
    free_mail_share: number | null;
  };
  margins: ReturnType<typeof expectedMargins>;
  burn: Burn;
  runs: Pick<
    CellRun,
    | "run_id"
    | "status"
    | "cost_gbp"
    | "max_cost_gbp"
    | "rows"
    | "with_email"
    | "started_at"
    | "finished_at"
    | "error"
  >[];
  assumed: boolean;
}

export async function cellDetail(
  storage: Storage,
  cellId: string,
  o: { includeSynthetic?: boolean; now?: Date } = {},
): Promise<CellDetail | null> {
  const c = await storage.cells.get(cellId);
  if (!c || (c.synthetic && !o.includeSynthetic)) return null;
  const cfg = loadMappingConfig();
  const offers = loadOffersConfig();
  const members = (await storage.cellMembers.forCell(cellId)).filter(
    (m) => o.includeSynthetic || !m.synthetic,
  );
  const ids = members.map((m) => m.business_id);
  const emails = await storage.contacts.emailsFor(ids);
  // Opted out: the business itself, its Companies House number, an address we hold or its domain.
  const keys = new Map<string, string>();
  for (const id of ids) {
    keys.set(`business:${id}`, id);
    if (id.startsWith("gb-ch:")) keys.set(`entity:${id.slice(6)}`, id);
  }
  for (const e of emails) {
    keys.set(e.email.toLowerCase(), e.business_id);
    keys.set((e.email.split("@")[1] ?? "").toLowerCase(), e.business_id);
  }
  const listed = await storage.burn.suppressed(
    [...keys.keys()].filter(Boolean),
    (o.now ?? new Date()).toISOString(),
  );
  const optedOut = new Set([...listed].map((k) => keys.get(k)).filter((x): x is string => !!x));
  const burn = computeBurn(
    ids,
    await storage.burn.allocations(cellId, o.includeSynthetic ?? false),
    await storage.burn.contacted(ids),
    optedOut,
  );
  const runs = (await storage.cellRuns.forCell(cellId))
    .filter((r) => o.includeSynthetic || !r.synthetic)
    .map((r) => ({
      run_id: r.run_id,
      status: r.status,
      cost_gbp: r.cost_gbp,
      max_cost_gbp: r.max_cost_gbp,
      rows: r.rows,
      with_email: r.with_email,
      started_at: r.started_at,
      finished_at: r.finished_at,
      error: r.error,
    }));
  return {
    cell: {
      ...summary(c, offers, cfg, burn.approved),
      registry_as_of: c.registry_as_of,
      densities: c.densities,
      corporate_share: c.corporate_share,
      sole_trader_share: c.sole_trader_share,
      free_mail_share: c.free_mail_share,
    },
    margins: c.mapped_at
      ? expectedMargins(c, offers, cfg.expected_margin, loadModelsConfig().usd_to_gbp)
      : [],
    burn,
    runs,
    assumed: cfg.expected_margin.assumed,
  };
}

const round = (n: number) => Math.round(n * 1e6) / 1e6;
