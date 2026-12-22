import type { CampaignAllocation, Contact, Market, MarketCell } from "@ae/contracts";
import type { SqlDriver, SqlStatement, SqlValue } from "./driver.ts";
import { type ErasureHashSlot, erasedAmong, erasureHashSlot } from "./erasure-hash.ts";

/**
 * Outbound overhaul Phase 2 (PLAN-outbound.md §3): the Market Map's storage. `market_cells`,
 * `market_cell_runs` and `entities` are in the core database; `cell_members` is in the facts database
 * (beside `businesses`). No statement here touches both (the placement test checks every SQL string).
 */

const b = (v: boolean) => (v ? 1 : 0);
const j = (v: unknown) => JSON.stringify(v);
const parse = <T>(v: unknown, fallback: T): T =>
  typeof v === "string" && v !== "" ? (JSON.parse(v) as T) : fallback;
const numOrNull = (v: unknown) => (v === null || v === undefined ? null : Number(v));

function insert(table: string, row: Record<string, SqlValue>, conflict = ""): SqlStatement {
  const cols = Object.keys(row);
  return {
    sql: `INSERT INTO ${table} (${cols.join(", ")}) VALUES (${cols.map(() => "?").join(", ")})${conflict ? ` ${conflict}` : ""}`,
    params: cols.map((c) => row[c] as SqlValue),
  };
}

/** A cell as config defines it (the static part; counts come from mapping runs and the registry). */
export interface CellDefinition {
  cell_id: string;
  market: Market;
  region_code: string;
  region_name: string;
  maps_category: string;
  sic_codes: string[];
  naics_codes: string[];
}

/** What one mapping run measured for a cell (written by the aggregation step). */
export interface CellMeasurement {
  cell_id: string;
  treg_rows: number;
  treg_with_email: number;
  densities: MarketCell["densities"];
  ch_match_rate: number | null;
  corporate_share: number | null;
  free_mail_share: number | null;
  sole_trader_share: number | null;
  offer_fit: MarketCell["offer_fit"];
  mapped_at: string;
  run_cost_gbp: number;
  source_ids: string[];
  run_id: string;
  synthetic: boolean;
}

export type CellRunStatus =
  | "validated"
  | "started"
  | "polling"
  | "done"
  | "failed"
  | "over_budget"
  /** Stopped at Phase 8's end (migration 0047): never resumed; what it recorded is kept. */
  | "cancelled";

export interface CellRun {
  run_id: string;
  cell_id: string;
  provider_job_id: string | null;
  effect_key: string | null;
  status: CellRunStatus;
  rows: number;
  with_email: number;
  max_cost_gbp: number;
  cost_gbp: number;
  data_hash: string | null;
  error: string | null;
  synthetic: boolean;
  started_at: string;
  finished_at: string | null;
}

export interface CellMember {
  cell_id: string;
  business_id: string;
  market: Market;
  placed_by: string;
  registry_match: boolean;
  recipient_type: "corporate" | "sole_trader" | "partnership" | "unknown";
  rating: number | null;
  review_count: number | null;
  has_website: boolean;
  domain: string | null;
  has_email: boolean;
  free_mail: boolean;
  claimed: boolean | null;
  business_status: string | null;
  first_run_id: string;
  last_run_id: string;
  first_seen_at: string;
  last_seen_at: string;
  synthetic: boolean;
}

export type StoredCell = MarketCell & { updated_at: string };

const cellRow = (r: Record<string, unknown>): StoredCell => ({
  cell_id: r.cell_id as string,
  market: r.market as Market,
  region_code: r.region_code as string,
  region_name: r.region_name as string,
  maps_category: r.maps_category as string,
  sic_codes: parse(r.sic_codes, []),
  naics_codes: parse(r.naics_codes, []),
  registry_count: numOrNull(r.registry_count),
  registry_source: (r.registry_source as string | null) ?? null,
  registry_as_of: (r.registry_as_of as string | null) ?? null,
  treg_rows: Number(r.treg_rows),
  treg_with_email: Number(r.treg_with_email),
  coverage: numOrNull(r.coverage),
  densities: parse(r.densities, {}),
  ch_match_rate: numOrNull(r.ch_match_rate),
  corporate_share: numOrNull(r.corporate_share),
  free_mail_share: numOrNull(r.free_mail_share),
  sole_trader_share: numOrNull(r.sole_trader_share),
  offer_fit: parse(r.offer_fit, {}),
  priority: Number(r.priority),
  mapped_at: (r.mapped_at as string | null) ?? null,
  cost_gbp: Number(r.cost_gbp),
  source_ids: parse(r.source_ids, []),
  run_id: (r.run_id as string | null) ?? null,
  synthetic: Number(r.synthetic) === 1,
  updated_at: r.updated_at as string,
});

const runRow = (r: Record<string, unknown>): CellRun => ({
  run_id: r.run_id as string,
  cell_id: r.cell_id as string,
  provider_job_id: (r.provider_job_id as string | null) ?? null,
  effect_key: (r.effect_key as string | null) ?? null,
  status: r.status as CellRunStatus,
  rows: Number(r.rows),
  with_email: Number(r.with_email),
  max_cost_gbp: Number(r.max_cost_gbp),
  cost_gbp: Number(r.cost_gbp),
  data_hash: (r.data_hash as string | null) ?? null,
  error: (r.error as string | null) ?? null,
  synthetic: Number(r.synthetic) === 1,
  started_at: r.started_at as string,
  finished_at: (r.finished_at as string | null) ?? null,
});

const memberRow = (r: Record<string, unknown>): CellMember => ({
  cell_id: r.cell_id as string,
  business_id: r.business_id as string,
  market: r.market as Market,
  placed_by: r.placed_by as string,
  registry_match: Number(r.registry_match) === 1,
  recipient_type: r.recipient_type as CellMember["recipient_type"],
  rating: numOrNull(r.rating),
  review_count: numOrNull(r.review_count),
  has_website: Number(r.has_website) === 1,
  domain: (r.domain as string | null) ?? null,
  has_email: Number(r.has_email) === 1,
  free_mail: Number(r.free_mail) === 1,
  claimed: r.claimed === null || r.claimed === undefined ? null : Number(r.claimed) === 1,
  business_status: (r.business_status as string | null) ?? null,
  first_run_id: r.first_run_id as string,
  last_run_id: r.last_run_id as string,
  first_seen_at: r.first_seen_at as string,
  last_seen_at: r.last_seen_at as string,
  synthetic: Number(r.synthetic) === 1,
});

export interface PlanRow {
  plan_id: string;
  inputs_hash: string;
  campaigns: unknown[];
  decision_id: string | null;
  status: "proposed" | "decided" | "defaulted" | "superseded";
  synthetic: boolean;
  created_at: string;
  decided_at?: string | null;
}

const planRow = (r: Record<string, unknown>): PlanRow => ({
  plan_id: r.plan_id as string,
  inputs_hash: r.inputs_hash as string,
  campaigns: JSON.parse((r.campaigns as string) || "[]"),
  decision_id: (r.decision_id as string | null) ?? null,
  status: r.status as PlanRow["status"],
  synthetic: Number(r.synthetic) === 1,
  created_at: r.created_at as string,
  decided_at: (r.decided_at as string | null) ?? null,
});

const allocationRow = (r: Record<string, unknown>): CampaignAllocation => ({
  opportunity_id: r.opportunity_id as string,
  version: Number(r.version),
  business_id: r.business_id as CampaignAllocation["business_id"],
  cell_id: (r.cell_id as CampaignAllocation["cell_id"]) ?? null,
  origin: r.origin as CampaignAllocation["origin"],
  state: r.state as CampaignAllocation["state"],
  approval_id: r.approval_id as string,
  plan_id: (r.plan_id as string | null) ?? null,
  approved_at: r.approved_at as string,
  updated_at: r.updated_at as string,
  synthetic: Number(r.synthetic) === 1,
});

/** One offer_research row (icp_research@1's record of a URL). */
export interface OfferResearchRow {
  offer_research_id: string;
  url: string;
  fetched_at: string | null;
  summary: string | null;
  proof: unknown[];
  pricing: unknown[];
  model: string | null;
  calls: number;
  cost_gbp: number;
  status: "queued" | "running" | "done" | "failed";
  run_id: string | null;
  synthetic: boolean;
  created_at: string;
}
const researchRow = (r: Record<string, unknown>): OfferResearchRow => ({
  offer_research_id: r.offer_research_id as string,
  url: r.url as string,
  fetched_at: (r.fetched_at as string | null) ?? null,
  summary: (r.summary as string | null) ?? null,
  proof: JSON.parse((r.proof as string) || "[]"),
  pricing: JSON.parse((r.pricing as string) || "[]"),
  model: (r.model as string | null) ?? null,
  calls: Number(r.calls),
  cost_gbp: Number(r.cost_gbp),
  status: r.status as OfferResearchRow["status"],
  run_id: (r.run_id as string | null) ?? null,
  synthetic: Number(r.synthetic) === 1,
  created_at: r.created_at as string,
});

/** An ICP as stored: a `segments` row labelled hypothesis, linked to its research. */
export interface IcpSegmentRow {
  segment_id: string;
  market: Market;
  region: string | null;
  industry_code: string | null;
  size_band: string | null;
  filters: Record<string, unknown>;
  est_population: number | null;
  population_source: string | null;
  offer_research_id: string | null;
  label: string | null;
  as_of: string;
  synthetic: boolean;
}

export interface CandidateIcpRow {
  candidate_id: string;
  business_id: string;
  reply_id: string | null;
  maps_category: string | null;
  sic_codes: string[];
  naics_codes: string[];
  market: Market;
  region: string | null;
  status: "open" | "used" | "dismissed";
  offer_research_id: string | null;
  synthetic: boolean;
  created_at: string;
}

/** IN-lists stay well under SQLite's and D1's bound-parameter limits. */
function chunks<T>(xs: T[], n = 90): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < xs.length; i += n) out.push(xs.slice(i, i + n));
  return out;
}

export interface OutboundReportRow {
  report_id: string;
  business_id: string;
  opportunity_id: string;
  offer_id: string;
  contact_id: string;
  /** Each finding: a key, its value, and where it came from (held data, or the home page's text). */
  findings: {
    key: string;
    value: string | number | boolean | null;
    source: string;
    evidence?: string;
  }[];
  uses_rank: boolean;
  cost_gbp: number;
  run_id: string | null;
  synthetic: boolean;
  created_at: string;
}

export function outboundStorage(db: SqlDriver, erasure: ErasureHashSlot = erasureHashSlot()) {
  const now = () => new Date().toISOString();
  return {
    /**
     * Spend on businesses never contacted (outbound Phase 5, PLAN-outbound.md §8): real (not dry-run, not
     * synthetic) per-business cost events whose business has no sent touch. Pull-based enrichment keeps
     * this near zero; the cockpit shows it.
     */
    businessSpend: {
      neverContacted: async (
        o: { since?: string; limit?: number } = {},
      ): Promise<{
        businesses: number;
        spent_gbp: number;
        rows: { business_id: string; spent_gbp: number; calls: number; last_at: string }[];
      }> => {
        const where = [
          "c.business_id IS NOT NULL",
          "c.dry_run = 0",
          "c.synthetic = 0",
          "NOT EXISTS (SELECT 1 FROM touches t WHERE t.business_id = c.business_id AND t.sent_at IS NOT NULL)",
        ];
        const args: SqlValue[] = [];
        if (o.since) {
          where.push("c.at >= ?");
          args.push(o.since);
        }
        const rows = await db.all<{
          business_id: string;
          spent_gbp: number;
          calls: number;
          last_at: string;
        }>(
          `SELECT c.business_id AS business_id, SUM(c.amount_gbp) AS spent_gbp, COUNT(*) AS calls, MAX(c.at) AS last_at
           FROM cost_events c WHERE ${where.join(" AND ")}
           GROUP BY c.business_id ORDER BY spent_gbp DESC, c.business_id`,
          args,
        );
        const all = rows.map((r) => ({
          business_id: r.business_id,
          spent_gbp: Math.round(Number(r.spent_gbp) * 1e6) / 1e6,
          calls: Number(r.calls),
          last_at: r.last_at,
        }));
        return {
          businesses: all.length,
          spent_gbp: Math.round(all.reduce((t, r) => t + r.spent_gbp, 0) * 1e6) / 1e6,
          rows: all.slice(0, o.limit ?? 50),
        };
      },
    },
    /**
     * Outbound Phase 7 (PLAN-outbound.md §11 Phase 7): the reads behind Missions, the tracks view and the
     * CRM row. Core store only; every figure is counted here or in code, never by a model. Holdout touches
     * are never counted or listed (rule 22).
     */
    outboundCockpit: {
      /** Per business in one campaign: sent (and whether only dry runs), replied, positive, paid. */
      campaignActivity: async (
        opportunityId: string,
        o: { includeSynthetic?: boolean } = {},
      ): Promise<
        {
          business_id: string;
          sent: boolean;
          sent_real: boolean;
          replied: boolean;
          positive: boolean;
          paid_gbp: number;
          last_touch_at: string | null;
        }[]
      > => {
        const syn = o.includeSynthetic ? "" : " AND t.synthetic = 0";
        const touches = await db.all<{
          business_id: string;
          real: number;
          last: string | null;
        }>(
          `SELECT t.business_id AS business_id, MAX(CASE WHEN t.dry_run = 0 THEN 1 ELSE 0 END) AS real,
             MAX(t.sent_at) AS last
           FROM touches t WHERE t.opportunity_id = ? AND t.sent_at IS NOT NULL AND t.holdout = 0${syn}
           GROUP BY t.business_id`,
          [opportunityId],
        );
        const replies = await db.all<{ business_id: string; positive: number }>(
          `SELECT t.business_id AS business_id, MAX(CASE WHEN r.class = 'positive' THEN 1 ELSE 0 END) AS positive
           FROM replies r JOIN touches t ON t.touch_id = r.touch_id
           WHERE t.opportunity_id = ? AND t.holdout = 0 AND r.class NOT IN ('bounce', 'auto_reply')${syn}
           GROUP BY t.business_id`,
          [opportunityId],
        );
        const sales = await db.all<{ business_id: string; gbp: number }>(
          `SELECT s.business_id AS business_id, SUM(s.amount_gbp) AS gbp FROM opportunity_sales s
           WHERE s.opportunity_id = ? AND s.test_mode = 0${o.includeSynthetic ? "" : " AND s.synthetic = 0"}
           GROUP BY s.business_id`,
          [opportunityId],
        );
        const ids = new Set([
          ...touches.map((t) => t.business_id),
          ...replies.map((r) => r.business_id),
          ...sales.map((x) => x.business_id),
        ]);
        return [...ids].sort().map((id) => {
          const t = touches.find((x) => x.business_id === id);
          const r = replies.find((x) => x.business_id === id);
          const paid = Number(sales.find((x) => x.business_id === id)?.gbp ?? 0);
          return {
            business_id: id,
            sent: !!t,
            sent_real: Number(t?.real ?? 0) === 1,
            replied: !!r,
            positive: Number(r?.positive ?? 0) === 1,
            paid_gbp: Math.round(paid * 100) / 100,
            last_touch_at: t?.last ?? null,
          };
        });
      },
      /** Spend recorded against a campaign, per node and business (real and simulated apart). */
      campaignCosts: async (
        opportunityId: string,
        o: { includeSynthetic?: boolean } = {},
      ): Promise<
        { node_id: string | null; business_id: string | null; dry_run: boolean; gbp: number }[]
      > =>
        (
          await db.all<{
            node_id: string | null;
            business_id: string | null;
            dry_run: number;
            gbp: number;
          }>(
            `SELECT node_id, business_id, dry_run, SUM(amount_gbp) AS gbp FROM cost_events
             WHERE opportunity_id = ?${o.includeSynthetic ? "" : " AND synthetic = 0"}
             GROUP BY node_id, business_id, dry_run ORDER BY node_id, business_id`,
            [opportunityId],
          )
        ).map((r) => ({
          node_id: r.node_id,
          business_id: r.business_id,
          dry_run: Number(r.dry_run) === 1,
          gbp: Math.round(Number(r.gbp) * 1e6) / 1e6,
        })),
      /**
       * Per origin, for the tracks view: allocations, sendable leads (ever enriched or sent), real sends,
       * replies (not bounces or auto-replies) and positive replies, and real spend on the origin's
       * allocated businesses (cost events of the same campaign and business).
       */
      tracks: async (
        o: { includeSynthetic?: boolean } = {},
      ): Promise<
        {
          origin: string;
          allocated: number;
          sendable: number;
          sends: number;
          replies: number;
          positive: number;
          spend_gbp: number;
        }[]
      > => {
        const as = o.includeSynthetic ? "" : " AND a.synthetic = 0";
        const ts = o.includeSynthetic ? "" : " AND t.synthetic = 0";
        const alloc = await db.all<{ origin: string; n: number; sendable: number }>(
          `SELECT a.origin AS origin, COUNT(*) AS n,
             SUM(CASE WHEN a.state IN ('enriched', 'sent') OR EXISTS (
               SELECT 1 FROM allocation_events e WHERE e.opportunity_id = a.opportunity_id
                 AND e.business_id = a.business_id AND e.to_state IN ('enriched', 'sent')) THEN 1 ELSE 0 END) AS sendable
           FROM campaign_allocations a WHERE 1 = 1${as} GROUP BY a.origin`,
        );
        const sends = await db.all<{ origin: string; n: number }>(
          `SELECT t.origin AS origin, COUNT(*) AS n FROM touches t
           WHERE t.origin IS NOT NULL AND t.sent_at IS NOT NULL AND t.holdout = 0 AND t.dry_run = 0${ts}
           GROUP BY t.origin`,
        );
        const replies = await db.all<{ origin: string; n: number; pos: number }>(
          `SELECT t.origin AS origin, COUNT(DISTINCT r.touch_id) AS n,
             COUNT(DISTINCT CASE WHEN r.class = 'positive' THEN r.touch_id END) AS pos
           FROM replies r JOIN touches t ON t.touch_id = r.touch_id
           WHERE t.origin IS NOT NULL AND t.holdout = 0 AND t.dry_run = 0
             AND r.class NOT IN ('bounce', 'auto_reply')${ts}
           GROUP BY t.origin`,
        );
        const spend = await db.all<{ origin: string; gbp: number }>(
          `SELECT a.origin AS origin, COALESCE(SUM(c.amount_gbp), 0) AS gbp
           FROM cost_events c JOIN campaign_allocations a
             ON a.opportunity_id = c.opportunity_id AND a.business_id = c.business_id
           WHERE c.dry_run = 0${o.includeSynthetic ? "" : " AND c.synthetic = 0"}${as}
           GROUP BY a.origin`,
        );
        const n = (rows: { origin: string; n: number }[], k: string) =>
          Number(rows.find((r) => r.origin === k)?.n ?? 0);
        return ["icp", "signal", "local"].map((origin) => ({
          origin,
          allocated: n(alloc, origin),
          sendable: Number(alloc.find((r) => r.origin === origin)?.sendable ?? 0),
          sends: n(sends, origin),
          replies: n(replies, origin),
          positive: Number(replies.find((r) => r.origin === origin)?.pos ?? 0),
          spend_gbp:
            Math.round(Number(spend.find((r) => r.origin === origin)?.gbp ?? 0) * 1e6) / 1e6,
        }));
      },
      /** Real spend recorded against one business so far (the CRM row). */
      businessSpend: async (businessId: string): Promise<{ real_gbp: number; calls: number }> => {
        const [r] = await db.all<{ gbp: number; n: number }>(
          `SELECT COALESCE(SUM(amount_gbp), 0) AS gbp, COUNT(*) AS n FROM cost_events
           WHERE business_id = ? AND dry_run = 0 AND synthetic = 0`,
          [businessId],
        );
        return { real_gbp: Math.round(Number(r?.gbp ?? 0) * 1e6) / 1e6, calls: Number(r?.n ?? 0) };
      },
      /** The latest reason each held allocation of a campaign was held for. */
      heldFor: async (
        opportunityId: string,
        o: { includeSynthetic?: boolean } = {},
      ): Promise<{ business_id: string; reason: string; at: string }[]> =>
        db.all<{ business_id: string; reason: string; at: string }>(
          `SELECT a.business_id AS business_id, e.reason AS reason, e.at AS at
           FROM campaign_allocations a JOIN allocation_events e
             ON e.opportunity_id = a.opportunity_id AND e.business_id = a.business_id AND e.to_state = 'held'
           WHERE a.opportunity_id = ? AND a.state = 'held'${o.includeSynthetic ? "" : " AND a.synthetic = 0"}
             AND e.at = (SELECT MAX(x.at) FROM allocation_events x WHERE x.opportunity_id = a.opportunity_id
                           AND x.business_id = a.business_id AND x.to_state = 'held')
           ORDER BY a.business_id`,
          [opportunityId],
        ),
      /** Campaigns (opportunity ids) with allocations, newest approval first. */
      campaigns: async (
        o: { includeSynthetic?: boolean } = {},
      ): Promise<{ opportunity_id: string; plan_id: string | null; approved_at: string }[]> =>
        db.all<{ opportunity_id: string; plan_id: string | null; approved_at: string }>(
          `SELECT opportunity_id, MAX(plan_id) AS plan_id, MIN(approved_at) AS approved_at
           FROM campaign_allocations WHERE 1 = 1${o.includeSynthetic ? "" : " AND synthetic = 0"}
           GROUP BY opportunity_id ORDER BY approved_at DESC, opportunity_id`,
        ),
    },
    /** When we last sent anything to a business (the 90-day cooldown in the comply pre-check). */
    touchHistory: {
      /** The offer last sent to a business since `since` (one offer per contact window). */
      lastOffer: async (businessId: string, since: string): Promise<string | null> => {
        const [r] = await db.all<{ offer_id: string }>(
          `SELECT offer_id FROM touches WHERE business_id = ? AND sent_at IS NOT NULL AND sent_at >= ?
             AND offer_id IS NOT NULL ORDER BY sent_at DESC LIMIT 1`,
          [businessId, since],
        );
        return r?.offer_id ?? null;
      },
      lastSentAt: async (businessId: string): Promise<string | null> => {
        const [r] = await db.all<{ at: string | null }>(
          "SELECT MAX(sent_at) AS at FROM touches WHERE business_id = ? AND sent_at IS NOT NULL",
          [businessId],
        );
        return r?.at ?? null;
      },
    },
    /**
     * Outbound Phase 6 (PLAN-outbound.md §9): the cross-sell log (one cross-sell per customer per 60 days,
     * checked in code) and a customer's lifetime value from the sales ledger (real, live-mode rows only).
     */
    outboundAccounts: {
      lastCrossSell: async (
        businessId: string,
      ): Promise<{ offer_id: string; at: string } | null> => {
        const [r] = await db.all<{ offer_id: string; touched_at: string }>(
          `SELECT offer_id, touched_at FROM cross_sell_log WHERE business_id = ?
           ORDER BY touched_at DESC LIMIT 1`,
          [businessId],
        );
        return r ? { offer_id: r.offer_id, at: r.touched_at } : null;
      },
      addCrossSell: async (r: {
        business_id: string;
        offer_id: string;
        touch_id: string | null;
        touched_at: string;
        synthetic: boolean;
      }): Promise<void> => {
        await db.run(
          `INSERT INTO cross_sell_log (business_id, offer_id, touch_id, touched_at, synthetic)
           VALUES (?, ?, ?, ?, ?) ON CONFLICT (business_id, touched_at) DO NOTHING`,
          [r.business_id, r.offer_id, r.touch_id, r.touched_at, b(r.synthetic)],
        );
      },
      /**
       * Per origin, from the ledger only (rule 12): real sends (sent, not holdout, not synthetic), real
       * live-mode sales credited to those sends (paid less refunds), and real spend on the businesses
       * whose FIRST send was in that origin. The origin bandit reads this.
       */
      originLedger: async (): Promise<
        { origin: string; sends: number; paid_gbp: number; cost_gbp: number }[]
      > => {
        const sends = await db.all<{ origin: string; n: number }>(
          `SELECT origin, COUNT(*) AS n FROM touches
           WHERE origin IS NOT NULL AND sent_at IS NOT NULL AND holdout = 0 AND synthetic = 0
           GROUP BY origin`,
        );
        const paid = await db.all<{ origin: string; gbp: number }>(
          `SELECT t.origin AS origin, COALESCE(SUM(s.amount_gbp), 0) AS gbp
           FROM opportunity_sales s JOIN touches t ON t.touch_id = s.touch_id
           WHERE t.origin IS NOT NULL AND s.test_mode = 0 AND s.synthetic = 0 AND t.synthetic = 0
           GROUP BY t.origin`,
        );
        const cost = await db.all<{ origin: string; gbp: number }>(
          `WITH firsts AS (
             SELECT t.business_id, t.origin FROM touches t
             WHERE t.origin IS NOT NULL AND t.sent_at IS NOT NULL AND t.synthetic = 0
               AND t.sent_at = (SELECT MIN(u.sent_at) FROM touches u
                                WHERE u.business_id = t.business_id AND u.origin IS NOT NULL
                                  AND u.sent_at IS NOT NULL AND u.synthetic = 0)
             GROUP BY t.business_id)
           SELECT f.origin AS origin, COALESCE(SUM(c.amount_gbp), 0) AS gbp
           FROM cost_events c JOIN firsts f ON f.business_id = c.business_id
           WHERE c.dry_run = 0 AND c.synthetic = 0
           GROUP BY f.origin`,
        );
        const r6 = (x: number) => Math.round(Number(x) * 1e6) / 1e6;
        return ["icp", "signal", "local"].map((origin) => ({
          origin,
          sends: Number(sends.find((x) => x.origin === origin)?.n ?? 0),
          paid_gbp: r6(paid.find((x) => x.origin === origin)?.gbp ?? 0),
          cost_gbp: r6(cost.find((x) => x.origin === origin)?.gbp ?? 0),
        }));
      },
      lifetime: async (
        businessId: string,
        o: { includeSynthetic?: boolean } = {},
      ): Promise<{
        paid_gbp: number;
        payments: number;
        first_paid_at: string | null;
        last_paid_at: string | null;
        offers: string[];
      }> => {
        const syn = o.includeSynthetic ? "" : " AND s.synthetic = 0";
        const [t] = await db.all<{ paid: number; n: number; first: string; last: string }>(
          `SELECT COALESCE(SUM(s.amount_gbp), 0) AS paid, SUM(CASE WHEN s.event = 'paid' THEN 1 ELSE 0 END) AS n,
             MIN(CASE WHEN s.event = 'paid' THEN s.at END) AS first,
             MAX(CASE WHEN s.event = 'paid' THEN s.at END) AS last
           FROM opportunity_sales s WHERE s.business_id = ? AND s.test_mode = 0${syn}`,
          [businessId],
        );
        const offers = await db.all<{ offer_id: string }>(
          `SELECT DISTINCT t.offer_id FROM opportunity_sales s JOIN touches t ON t.touch_id = s.touch_id
           WHERE s.business_id = ? AND s.event = 'paid' AND s.test_mode = 0 AND t.offer_id IS NOT NULL${syn}
           ORDER BY t.offer_id`,
          [businessId],
        );
        return {
          paid_gbp: Math.round(Number(t?.paid ?? 0) * 100) / 100,
          payments: Number(t?.n ?? 0),
          first_paid_at: t?.first ?? null,
          last_paid_at: t?.last ?? null,
          offers: offers.map((r) => r.offer_id),
        };
      },
    },
    /** report@1's output (outbound Phase 5): one per business × campaign × offer. */
    outboundReports: {
      put: async (r: OutboundReportRow): Promise<void> => {
        await db.run(
          `INSERT INTO outbound_reports (report_id, business_id, opportunity_id, offer_id, contact_id, findings,
             uses_rank, cost_gbp, run_id, synthetic, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT (business_id, opportunity_id, offer_id) DO UPDATE SET contact_id = excluded.contact_id,
             findings = excluded.findings, uses_rank = excluded.uses_rank,
             cost_gbp = outbound_reports.cost_gbp + excluded.cost_gbp, run_id = excluded.run_id,
             created_at = excluded.created_at`,
          [
            r.report_id,
            r.business_id,
            r.opportunity_id,
            r.offer_id,
            r.contact_id,
            JSON.stringify(r.findings),
            b(r.uses_rank),
            r.cost_gbp,
            r.run_id,
            b(r.synthetic),
            r.created_at,
          ],
        );
      },
      forBusiness: async (businessId: string): Promise<OutboundReportRow[]> =>
        (
          await db.all<Record<string, unknown>>(
            "SELECT * FROM outbound_reports WHERE business_id = ? ORDER BY created_at DESC, report_id",
            [businessId],
          )
        ).map((r) => ({
          report_id: r.report_id as string,
          business_id: r.business_id as string,
          opportunity_id: r.opportunity_id as string,
          offer_id: r.offer_id as string,
          contact_id: r.contact_id as string,
          findings: JSON.parse(r.findings as string) as OutboundReportRow["findings"],
          uses_rank: Number(r.uses_rank) === 1,
          cost_gbp: Number(r.cost_gbp),
          run_id: (r.run_id as string | null) ?? null,
          synthetic: Number(r.synthetic) === 1,
          created_at: r.created_at as string,
        })),
    },
    /** icp_research@1's records, one per URL researched (PLAN-outbound.md §4.2). */
    offerResearch: {
      create: async (r: {
        offer_research_id: string;
        url: string;
        run_id: string | null;
        synthetic: boolean;
      }): Promise<void> => {
        await db.run(
          `INSERT INTO offer_research (offer_research_id, url, status, run_id, synthetic, created_at)
           VALUES (?, ?, 'queued', ?, ?, ?) ON CONFLICT (offer_research_id) DO NOTHING`,
          [r.offer_research_id, r.url, r.run_id, b(r.synthetic), now()],
        );
      },
      /** Adds one model call (its real cost) before the answer is read: a crash still counts it. */
      addCall: async (id: string, costGbp: number, model: string): Promise<void> => {
        await db.run(
          `UPDATE offer_research SET calls = calls + 1, cost_gbp = cost_gbp + ?, model = ?, status = 'running'
           WHERE offer_research_id = ?`,
          [costGbp, model, id],
        );
      },
      finish: async (
        id: string,
        r: {
          status: "done" | "failed";
          fetched_at: string | null;
          summary: string | null;
          proof: unknown[];
          pricing: unknown[];
        },
      ): Promise<void> => {
        await db.run(
          `UPDATE offer_research SET status = ?, fetched_at = ?, summary = ?, proof = ?, pricing = ?
           WHERE offer_research_id = ?`,
          [r.status, r.fetched_at, r.summary, j(r.proof), j(r.pricing), id],
        );
      },
      get: async (id: string): Promise<OfferResearchRow | null> => {
        const [r] = await db.all<Record<string, unknown>>(
          "SELECT * FROM offer_research WHERE offer_research_id = ?",
          [id],
        );
        return r ? researchRow(r) : null;
      },
      list: async (limit = 20): Promise<OfferResearchRow[]> =>
        (
          await db.all<Record<string, unknown>>(
            "SELECT * FROM offer_research ORDER BY created_at DESC, rowid DESC LIMIT ?",
            [limit],
          )
        ).map(researchRow),
      /** Research Archie approved that hasn't run yet (oldest first). */
      queued: async (limit = 5): Promise<OfferResearchRow[]> =>
        (
          await db.all<Record<string, unknown>>(
            "SELECT * FROM offer_research WHERE status = 'queued' ORDER BY created_at, rowid LIMIT ?",
            [limit],
          )
        ).map(researchRow),
      /** Model calls already spent on this URL since `since` (the ≤ 5 per URL rule). */
      callsForUrl: async (url: string, since: string): Promise<number> => {
        const [r] = await db.all<{ n: number | null }>(
          "SELECT SUM(calls) AS n FROM offer_research WHERE url = ? AND created_at >= ?",
          [url, since],
        );
        return Number(r?.n ?? 0);
      },
    },
    /** ICPs: segments labelled hypothesis, linked to their research. */
    icps: {
      put: async (x: IcpSegmentRow): Promise<void> => {
        await db.run(
          `INSERT INTO segments (segment_id, market, region, industry_code, size_band, filters, est_population,
             population_source, as_of, synthetic, offer_research_id, label)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT (segment_id) DO UPDATE SET filters = excluded.filters, est_population = excluded.est_population,
             population_source = excluded.population_source, as_of = excluded.as_of`,
          [
            x.segment_id,
            x.market,
            x.region,
            x.industry_code,
            x.size_band,
            j(x.filters),
            x.est_population,
            x.population_source,
            x.as_of,
            b(x.synthetic),
            x.offer_research_id,
            x.label,
          ],
        );
      },
      /** Every ICP (optionally one research's), oldest first. */
      list: async (o: { offer_research_id?: string } = {}): Promise<IcpSegmentRow[]> =>
        (
          await db.all<Record<string, unknown>>(
            o.offer_research_id
              ? "SELECT * FROM segments WHERE offer_research_id = ? ORDER BY segment_id"
              : "SELECT * FROM segments WHERE offer_research_id IS NOT NULL ORDER BY segment_id",
            o.offer_research_id ? [o.offer_research_id] : [],
          )
        ).map((r) => ({
          segment_id: r.segment_id as string,
          market: r.market as Market,
          region: (r.region as string | null) ?? null,
          industry_code: (r.industry_code as string | null) ?? null,
          size_band: (r.size_band as string | null) ?? null,
          filters: JSON.parse((r.filters as string) || "{}"),
          est_population: r.est_population === null ? null : Number(r.est_population),
          population_source: (r.population_source as string | null) ?? null,
          offer_research_id: (r.offer_research_id as string | null) ?? null,
          label: (r.label as string | null) ?? null,
          as_of: r.as_of as string,
          synthetic: Number(r.synthetic) === 1,
        })),
    },
    /** A local business that replied positively and matched no ICP (no model call at reply time). */
    candidateIcps: {
      add: async (c: Omit<CandidateIcpRow, "status" | "offer_research_id">): Promise<boolean> =>
        (
          await db.run(
            `INSERT INTO candidate_icps (candidate_id, business_id, reply_id, maps_category, sic_codes, naics_codes,
               market, region, status, synthetic, created_at)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'open', ?, ?) ON CONFLICT DO NOTHING`,
            [
              c.candidate_id,
              c.business_id,
              c.reply_id,
              c.maps_category,
              j(c.sic_codes),
              j(c.naics_codes),
              c.market,
              c.region,
              b(c.synthetic),
              c.created_at,
            ],
          )
        ).changes > 0,
      open: async (): Promise<CandidateIcpRow[]> =>
        (
          await db.all<Record<string, unknown>>(
            "SELECT * FROM candidate_icps WHERE status = 'open' ORDER BY created_at, candidate_id",
          )
        ).map((r) => ({
          candidate_id: r.candidate_id as string,
          business_id: r.business_id as string,
          reply_id: (r.reply_id as string | null) ?? null,
          maps_category: (r.maps_category as string | null) ?? null,
          sic_codes: JSON.parse((r.sic_codes as string) || "[]"),
          naics_codes: JSON.parse((r.naics_codes as string) || "[]"),
          market: r.market as Market,
          region: (r.region as string | null) ?? null,
          status: r.status as CandidateIcpRow["status"],
          offer_research_id: (r.offer_research_id as string | null) ?? null,
          synthetic: Number(r.synthetic) === 1,
          created_at: r.created_at as string,
        })),
      markUsed: async (ids: string[], offerResearchId: string): Promise<void> => {
        for (const part of chunks(ids))
          await db.run(
            `UPDATE candidate_icps SET status = 'used', offer_research_id = ?
             WHERE candidate_id IN (${part.map(() => "?").join(",")})`,
            [offerResearchId, ...part],
          );
      },
    },
    /** Signal reads the origins need (facts store only). */
    originSignals: {
      /** Each engine signal's newest value for a business (next_best_offer@1's inputs). */
      valuesFor: async (
        businessId: string,
      ): Promise<{ definition_id: string; value: number | null; observed_at: string }[]> =>
        (
          await db.all<{ definition_id: string; value: string | null; observed_at: string }>(
            `SELECT definition_id, value, observed_at FROM signals s
             WHERE business_id = ? AND kind = 'engine' AND observed_at = (
               SELECT MAX(observed_at) FROM signals x
               WHERE x.business_id = s.business_id AND x.definition_id = s.definition_id AND x.kind = 'engine')
             ORDER BY definition_id`,
            [businessId],
          )
        ).map((r) => {
          const n = r.value === null ? null : Number(r.value);
          return {
            definition_id: r.definition_id,
            value: n === null || Number.isNaN(n) ? null : n,
            observed_at: r.observed_at,
          };
        }),
      /** Every signal on a business, newest first, with its source and date (the CRM row). */
      listFor: async (
        businessId: string,
        limit = 50,
      ): Promise<
        {
          definition_id: string;
          kind: string;
          value: string | null;
          source_id: string | null;
          observed_at: string;
          untrusted: boolean;
        }[]
      > =>
        (
          await db.all<{
            definition_id: string;
            kind: string;
            value: string | null;
            source_id: string | null;
            observed_at: string;
            untrusted: number;
          }>(
            `SELECT definition_id, kind, value, source_id, observed_at, untrusted FROM signals
             WHERE business_id = ? ORDER BY observed_at DESC, definition_id LIMIT ?`,
            [businessId, limit],
          )
        ).map((r) => ({ ...r, untrusted: Number(r.untrusted) === 1 })),
      /** The newest signal for a business since `since` (signal priority, §4.4). */
      latestFor: async (
        businessId: string,
        since: string,
      ): Promise<{ signal_key: string; definition_id: string; observed_at: string } | null> => {
        const [r] = await db.all<{
          signal_key: string;
          definition_id: string;
          observed_at: string;
        }>(
          `SELECT signal_key, definition_id, observed_at FROM signals
           WHERE business_id = ? AND observed_at >= ? AND kind = 'engine'
           ORDER BY observed_at DESC, signal_key LIMIT 1`,
          [businessId, since],
        );
        return r ?? null;
      },
      /** Signal counts per industry (SIC) since `since`: the hot sectors. */
      /**
       * The SIC codes with the most engine signals since `since` (UK: each signal's company's first SIC
       * code). US businesses carry no registry code per business yet, so the US list is empty.
       */
      hotIndustries: async (
        market: Market,
        since: string,
      ): Promise<{ industry_code: string; n: number }[]> =>
        market !== "UK"
          ? []
          : (
              await db.all<{ industry_code: string; n: number }>(
                `SELECT json_extract(e.sic_codes, '$[0]') AS industry_code, COUNT(*) AS n FROM signals s
                 JOIN entities e ON e.entity_id = substr(s.business_id, 7)
                 WHERE s.business_id LIKE 'gb-ch:%' AND s.kind = 'engine' AND s.market = 'UK'
                   AND s.observed_at >= ? AND json_extract(e.sic_codes, '$[0]') IS NOT NULL
                 GROUP BY 1 ORDER BY n DESC, 1`,
                [since],
              )
            ).map((r) => ({ industry_code: String(r.industry_code), n: Number(r.n) })),
      /** UK companies incorporated on or after `since` (YYYY-MM-DD): their LAD and SIC codes. */
      incorporationsSince: async (
        since: string,
      ): Promise<{ lad_code: string; sic_codes: string[]; incorporation_date: string }[]> =>
        (
          await db.all<{ lad_code: string; sic_codes: string; incorporation_date: string }>(
            `SELECT lad_code, sic_codes, incorporation_date FROM entities
             WHERE incorporation_date >= ? AND lad_code IS NOT NULL AND company_status = 'active'`,
            [since],
          )
        ).map((r) => ({
          lad_code: r.lad_code,
          sic_codes: JSON.parse(r.sic_codes || "[]"),
          incorporation_date: r.incorporation_date,
        })),
      /** Businesses with an engine signal (not a Maps re-map delta) that have no `signal` origin row yet. */
      withoutSignalOrigin: async (
        limit = 500,
      ): Promise<{ business_id: string; observed_at: string; synthetic: boolean }[]> =>
        (
          await db.all<{ business_id: string; at: string; syn: number }>(
            `SELECT s.business_id AS business_id, MIN(s.observed_at) AS at, MAX(s.synthetic) AS syn FROM signals s
             WHERE s.kind = 'engine' AND s.business_id IS NOT NULL AND s.source_id <> 'treg_local_business'
               AND NOT EXISTS (SELECT 1 FROM business_origins o
                               WHERE o.business_id = s.business_id AND o.origin = 'signal')
             GROUP BY s.business_id ORDER BY s.business_id LIMIT ?`,
            [limit],
          )
        ).map((r) => ({
          business_id: r.business_id,
          observed_at: r.at,
          synthetic: Number(r.syn) === 1,
        })),
    },
    cells: {
      /** Create or refresh cells from config. Counts, densities and runs are kept. */
      define: async (defs: CellDefinition[]): Promise<void> => {
        if (!defs.length) return;
        const at = now();
        await db.batch(
          defs.map((d) =>
            insert(
              "market_cells",
              {
                cell_id: d.cell_id,
                market: d.market,
                region_code: d.region_code,
                region_name: d.region_name,
                maps_category: d.maps_category,
                sic_codes: j(d.sic_codes),
                naics_codes: j(d.naics_codes),
                updated_at: at,
              },
              `ON CONFLICT (cell_id) DO UPDATE SET region_name = excluded.region_name,
                 maps_category = excluded.maps_category, sic_codes = excluded.sic_codes,
                 naics_codes = excluded.naics_codes, updated_at = excluded.updated_at`,
            ),
          ),
        );
      },
      /** Registry counts (Companies House, Census CBP); coverage follows (null when the count is 0). */
      setRegistry: async (
        rows: {
          cell_id: string;
          registry_count: number;
          registry_source: string;
          registry_as_of: string;
        }[],
      ): Promise<void> => {
        if (!rows.length) return;
        const at = now();
        await db.batch(
          rows.map((r) => ({
            sql: `UPDATE market_cells SET registry_count = ?, registry_source = ?, registry_as_of = ?,
                    coverage = CASE WHEN ? > 0 THEN CAST(treg_rows AS REAL) / ? ELSE NULL END, updated_at = ?
                  WHERE cell_id = ?`,
            params: [
              r.registry_count,
              r.registry_source,
              r.registry_as_of,
              r.registry_count,
              r.registry_count,
              at,
              r.cell_id,
            ],
          })),
        );
      },
      /** The latest mapping run's measurements; the run's cost is added to the cell's total. */
      applyMeasurement: async (m: CellMeasurement): Promise<void> => {
        await db.run(
          `UPDATE market_cells SET treg_rows = ?, treg_with_email = ?,
             coverage = CASE WHEN registry_count > 0 THEN CAST(? AS REAL) / registry_count ELSE NULL END,
             densities = ?, ch_match_rate = ?, corporate_share = ?, free_mail_share = ?, sole_trader_share = ?,
             offer_fit = ?, mapped_at = ?, cost_gbp = cost_gbp + ?, source_ids = ?, run_id = ?, synthetic = ?,
             updated_at = ?
           WHERE cell_id = ?`,
          [
            m.treg_rows,
            m.treg_with_email,
            m.treg_rows,
            j(m.densities),
            m.ch_match_rate,
            m.corporate_share,
            m.free_mail_share,
            m.sole_trader_share,
            j(m.offer_fit),
            m.mapped_at,
            m.run_cost_gbp,
            j(m.source_ids),
            m.run_id,
            b(m.synthetic),
            now(),
            m.cell_id,
          ],
        );
      },
      setPriorities: async (rows: { cell_id: string; priority: number }[]): Promise<void> => {
        if (!rows.length) return;
        await db.batch(
          rows.map((r) => ({
            sql: "UPDATE market_cells SET priority = ? WHERE cell_id = ?",
            params: [r.priority, r.cell_id],
          })),
        );
      },
      get: async (cellId: string): Promise<StoredCell | null> => {
        const [r] = await db.all("SELECT * FROM market_cells WHERE cell_id = ?", [cellId]);
        return r ? cellRow(r) : null;
      },
      list: async (
        o: { market?: Market; includeSynthetic?: boolean } = {},
      ): Promise<StoredCell[]> => {
        const where: string[] = [];
        const p: SqlValue[] = [];
        if (o.market) {
          where.push("market = ?");
          p.push(o.market);
        }
        if (!o.includeSynthetic) where.push("synthetic = 0");
        return (
          await db.all(
            `SELECT * FROM market_cells ${where.length ? `WHERE ${where.join(" AND ")}` : ""}
             ORDER BY market, region_code, maps_category`,
            p,
          )
        ).map(cellRow);
      },
      /**
       * Companies House registry counts per LAD for one cell's SIC codes: active companies, not dormant
       * (accounts category dormant, or SIC 99999), each counted once however many of the codes it has.
       */
      ukRegistryCounts: async (sicCodes: string[]): Promise<{ lad: string; n: number }[]> => {
        if (!sicCodes.length) return [];
        return (
          await db.all<{ lad: string; n: number }>(
            `SELECT e.lad_code AS lad, COUNT(DISTINCT e.entity_id) AS n
             FROM entities e, json_each(e.sic_codes) s
             WHERE e.lad_code IS NOT NULL AND e.company_status = 'active'
               AND COALESCE(e.accounts_category, '') <> 'dormant'
               AND NOT EXISTS (SELECT 1 FROM json_each(e.sic_codes) d WHERE d.value = '99999')
               AND s.value IN (${sicCodes.map(() => "?").join(", ")})
             GROUP BY e.lad_code`,
            sicCodes,
          )
        ).map((r) => ({ lad: r.lad, n: Number(r.n) }));
      },
      /**
       * Companies House companies held per LAD (any status): the Phase 8 precondition (Archie,
       * 2026-12-07). A UK cell doesn't map until its borough has at least one; it shows "waiting for CH
       * data" instead.
       */
      ukCompaniesByLad: async (): Promise<Map<string, number>> =>
        new Map(
          (
            await db.all<{ lad: string; n: number }>(
              `SELECT lad_code AS lad, COUNT(*) AS n FROM entities
               WHERE lad_code IS NOT NULL GROUP BY lad_code`,
            )
          ).map((r) => [r.lad, Number(r.n)]),
        ),
      /** The LAD a UK postcode is in, from companies we hold at that exact postcode (core: entities). */
      ladForPostcode: async (postcode: string): Promise<string | null> => {
        const rows = await db.all<{ lad_code: string; n: number }>(
          `SELECT lad_code, COUNT(*) AS n FROM entities WHERE postcode = ? AND lad_code IS NOT NULL
           GROUP BY lad_code ORDER BY n DESC LIMIT 2`,
          [postcode],
        );
        // Two LADs for one postcode can't both be right: no answer rather than a guess.
        return rows.length === 1 ? (rows[0]?.lad_code ?? null) : null;
      },
    },
    /**
     * Lead burn inputs for one cell (core only: allocations, real sent touches, the suppression list).
     * Burn is derived at read time from what happened; nothing stores it as a figure.
     */
    burn: {
      allocations: async (
        cellId: string,
        includeSynthetic = false,
      ): Promise<{ business_id: string; state: string }[]> =>
        db.all<{ business_id: string; state: string }>(
          `SELECT business_id, state FROM campaign_allocations WHERE cell_id = ?${includeSynthetic ? "" : " AND synthetic = 0"}`,
          [cellId],
        ),
      /** Businesses allocated to a campaign, per cell (one query for the whole map). */
      allocatedByCell: async (includeSynthetic = false): Promise<Map<string, number>> =>
        new Map(
          (
            await db.all<{ cell_id: string; n: number }>(
              `SELECT cell_id, COUNT(DISTINCT business_id) AS n FROM campaign_allocations
               WHERE cell_id IS NOT NULL${includeSynthetic ? "" : " AND synthetic = 0"} GROUP BY cell_id`,
            )
          ).map((r) => [r.cell_id, Number(r.n)]),
        ),
      /** Businesses with a real send (not a dry run): sent, bounced or complained. */
      contacted: async (businessIds: string[]): Promise<Set<string>> => {
        const out = new Set<string>();
        for (const part of chunks(businessIds))
          for (const r of await db.all<{ business_id: string }>(
            `SELECT DISTINCT business_id FROM touches WHERE dry_run = 0
               AND status IN ('sent', 'bounced', 'complained')
               AND business_id IN (${part.map(() => "?").join(", ")})`,
            part,
          ))
            out.add(r.business_id);
        return out;
      },
      /** The given suppression keys that are listed now (lower-case). */
      suppressed: async (keys: string[], at: string): Promise<Set<string>> => {
        const out = new Set<string>();
        for (const part of chunks([...new Set(keys.map((k) => k.toLowerCase()))]))
          for (const r of await db.all<{ address: string }>(
            `SELECT address FROM suppressions WHERE (expires_at IS NULL OR expires_at > ?)
               AND address IN (${part.map(() => "?").join(", ")})`,
            [at, ...part],
          ))
            out.add(r.address);
        return out;
      },
    },
    /**
     * The lead-burn ledger (PLAN-outbound.md §7). Rows are created ONLY by the plan's decision path
     * (Archie's recorded approval); every state change also writes an append-only allocation event.
     */
    campaignAllocations: {
      createApproved: async (
        rows: CampaignAllocation[],
        o: { actor: string; reason: string; at: string },
      ): Promise<number> => {
        if (!rows.length) return 0;
        const before = await db.all<{ n: number }>(
          "SELECT COUNT(*) AS n FROM campaign_allocations WHERE opportunity_id = ?",
          [rows[0]?.opportunity_id as string],
        );
        const stmts: SqlStatement[] = [];
        for (const r of rows) {
          stmts.push(
            insert(
              "campaign_allocations",
              {
                opportunity_id: r.opportunity_id,
                version: r.version,
                business_id: r.business_id,
                cell_id: r.cell_id,
                origin: r.origin,
                state: r.state,
                approval_id: r.approval_id,
                plan_id: r.plan_id,
                approved_at: r.approved_at,
                updated_at: r.updated_at,
                synthetic: b(r.synthetic),
              },
              "ON CONFLICT (opportunity_id, business_id) DO NOTHING",
            ),
            insert(
              "allocation_events",
              {
                event_id: `alloc:${r.opportunity_id}:${r.business_id}:approved`,
                opportunity_id: r.opportunity_id,
                business_id: r.business_id,
                from_state: null,
                to_state: r.state,
                reason: o.reason,
                actor: o.actor,
                approval_id: r.approval_id,
                synthetic: b(r.synthetic),
                at: o.at,
              },
              "ON CONFLICT (event_id) DO NOTHING",
            ),
          );
        }
        await db.batch(stmts);
        const after = await db.all<{ n: number }>(
          "SELECT COUNT(*) AS n FROM campaign_allocations WHERE opportunity_id = ?",
          [rows[0]?.opportunity_id as string],
        );
        return Number(after[0]?.n ?? 0) - Number(before[0]?.n ?? 0);
      },
      forBusiness: async (businessId: string): Promise<CampaignAllocation[]> =>
        (
          await db.all<Record<string, unknown>>(
            "SELECT * FROM campaign_allocations WHERE business_id = ? ORDER BY approved_at",
            [businessId],
          )
        ).map(allocationRow),
      /** Allocations in these states, updated since `since` (the send queue, PLAN-outbound.md §4.4). */
      inStates: async (states: string[], since: string): Promise<CampaignAllocation[]> =>
        states.length
          ? (
              await db.all<Record<string, unknown>>(
                `SELECT * FROM campaign_allocations WHERE state IN (${states.map(() => "?").join(",")})
                 AND updated_at >= ? ORDER BY updated_at, business_id`,
                [...states, since],
              )
            ).map(allocationRow)
          : [],
      forOpportunity: async (opportunityId: string): Promise<CampaignAllocation[]> =>
        (
          await db.all<Record<string, unknown>>(
            "SELECT * FROM campaign_allocations WHERE opportunity_id = ? ORDER BY business_id",
            [opportunityId],
          )
        ).map(allocationRow),
      /** Moves one allocation to a new state, with its event (append-only). */
      setState: async (
        opportunityId: string,
        businessId: string,
        to: CampaignAllocation["state"],
        o: { reason: string; actor: string; at: string },
      ): Promise<boolean> => {
        const [cur] = await db.all<{ state: string; approval_id: string; synthetic: number }>(
          "SELECT state, approval_id, synthetic FROM campaign_allocations WHERE opportunity_id = ? AND business_id = ?",
          [opportunityId, businessId],
        );
        if (!cur || cur.state === to) return false;
        await db.batch([
          {
            sql: "UPDATE campaign_allocations SET state = ?, updated_at = ? WHERE opportunity_id = ? AND business_id = ?",
            params: [to, o.at, opportunityId, businessId],
          },
          insert("allocation_events", {
            event_id: crypto.randomUUID(),
            opportunity_id: opportunityId,
            business_id: businessId,
            from_state: cur.state,
            to_state: to,
            reason: o.reason,
            actor: o.actor,
            approval_id: cur.approval_id,
            synthetic: cur.synthetic,
            at: o.at,
          }),
        ]);
        return true;
      },
      /**
       * Allocations Archie approved that are still waiting to be pulled into the next 7 days' queue
       * (outbound Phase 5), oldest first, in live campaigns only (the gate re-checks each one).
       */
      waiting: async (): Promise<CampaignAllocation[]> =>
        (
          await db.all<Record<string, unknown>>(
            `SELECT * FROM campaign_allocations WHERE state = 'approved'
             ORDER BY approved_at, opportunity_id, business_id`,
          )
        ).map(allocationRow),
      /** How many allocations sit in each state, by origin (the queue panel and the held counts). */
      counts: async (): Promise<{ origin: string; state: string; n: number }[]> =>
        (
          await db.all<{ origin: string; state: string; n: number }>(
            `SELECT origin, state, COUNT(*) AS n FROM campaign_allocations
             WHERE synthetic = 0 GROUP BY origin, state ORDER BY origin, state`,
          )
        ).map((r) => ({ ...r, n: Number(r.n) })),
      /** Why allocations were held (allocation_events reasons, e.g. "verify:catchall"), with counts. */
      heldReasons: async (): Promise<{ reason: string; n: number }[]> =>
        (
          await db.all<{ reason: string; n: number }>(
            `SELECT e.reason AS reason, COUNT(*) AS n FROM allocation_events e
             JOIN campaign_allocations a ON a.opportunity_id = e.opportunity_id AND a.business_id = e.business_id
             WHERE e.to_state = 'held' AND a.state = 'held' AND a.synthetic = 0
             GROUP BY e.reason ORDER BY n DESC, reason`,
          )
        ).map((r) => ({ ...r, n: Number(r.n) })),
      /**
       * UI Phase 1 (the Hub's "Blocked by you" card): the real allocations held now whose hold reason
       * matches a SQL LIKE pattern (e.g. "comply:%named_person%"), one row per campaign × business.
       */
      heldMatching: async (
        pattern: string,
      ): Promise<{ opportunity_id: string; business_id: string }[]> =>
        db.all<{ opportunity_id: string; business_id: string }>(
          `SELECT DISTINCT a.opportunity_id AS opportunity_id, a.business_id AS business_id
           FROM campaign_allocations a JOIN allocation_events e
             ON e.opportunity_id = a.opportunity_id AND e.business_id = a.business_id
           WHERE a.state = 'held' AND a.synthetic = 0 AND e.to_state = 'held' AND e.reason LIKE ?
           ORDER BY a.opportunity_id, a.business_id`,
          [pattern],
        ),
      /**
       * UI Phase 1: businesses with a real positive reply (a real send, not holdout, not simulated) and
       * no real payment yet. They wait on the booking link or a real price (the Hub's blockers card).
       */
      positiveUnpaid: async (): Promise<string[]> =>
        (
          await db.all<{ business_id: string }>(
            `SELECT DISTINCT t.business_id AS business_id FROM replies r
             JOIN touches t ON t.touch_id = r.touch_id
             WHERE r.class = 'positive' AND r.synthetic = 0 AND t.synthetic = 0 AND t.holdout = 0
               AND t.dry_run = 0
               AND NOT EXISTS (SELECT 1 FROM opportunity_sales s WHERE s.business_id = t.business_id
                               AND s.test_mode = 0 AND s.synthetic = 0 AND s.amount_gbp > 0)
             ORDER BY t.business_id`,
          )
        ).map((r) => r.business_id),
      /** UI Phase 3: businesses with a real sale (not test mode, not synthetic, more than £0). */
      paidBusinesses: async (): Promise<string[]> =>
        (
          await db.all<{ business_id: string }>(
            `SELECT DISTINCT business_id FROM opportunity_sales
             WHERE test_mode = 0 AND synthetic = 0 AND amount_gbp > 0 AND business_id IS NOT NULL
             ORDER BY business_id`,
          )
        ).map((r) => r.business_id),
      /** Businesses already in a campaign (any state but released): never allocated twice. */
      taken: async (): Promise<Set<string>> =>
        new Set(
          (
            await db.all<{ business_id: string }>(
              "SELECT DISTINCT business_id FROM campaign_allocations WHERE state <> 'released'",
            )
          ).map((r) => r.business_id),
        ),
      /** Live arms (origin × cell × campaign) with work left: the arms cap reads this. */
      liveArms: async (): Promise<
        { opportunity_id: string; cell_id: string | null; origin: string }[]
      > =>
        db.all<{ opportunity_id: string; cell_id: string | null; origin: string }>(
          `SELECT DISTINCT opportunity_id, cell_id, origin FROM campaign_allocations
           WHERE state NOT IN ('released', 'exhausted') ORDER BY opportunity_id, cell_id`,
        ),
      events: async (opportunityId: string, businessId: string) =>
        db.all<{
          from_state: string | null;
          to_state: string;
          reason: string;
          actor: string;
          at: string;
        }>(
          `SELECT from_state, to_state, reason, actor, at FROM allocation_events
           WHERE opportunity_id = ? AND business_id = ? ORDER BY at, rowid`,
          [opportunityId, businessId],
        ),
    },
    /** Outbound plans (one per run of plan_generate) and Archie's rejections of cell × offer. */
    plans: {
      put: async (p: PlanRow): Promise<boolean> => {
        const r = await db.run(
          `INSERT INTO plan_proposals (plan_id, inputs_hash, campaigns, decision_id, status, synthetic, created_at)
           VALUES (?, ?, ?, ?, ?, ?, ?) ON CONFLICT (plan_id) DO NOTHING`,
          [
            p.plan_id,
            p.inputs_hash,
            j(p.campaigns),
            p.decision_id,
            p.status,
            b(p.synthetic),
            p.created_at,
          ],
        );
        return r.changes > 0;
      },
      get: async (planId: string): Promise<PlanRow | null> => {
        const [r] = await db.all<Record<string, unknown>>(
          "SELECT * FROM plan_proposals WHERE plan_id = ?",
          [planId],
        );
        return r ? planRow(r) : null;
      },
      /** The newest plans, newest first (the plan view's history). */
      recent: async (limit = 10): Promise<PlanRow[]> =>
        (
          await db.all<Record<string, unknown>>(
            "SELECT * FROM plan_proposals ORDER BY created_at DESC, rowid DESC LIMIT ?",
            [limit],
          )
        ).map(planRow),
      /** The newest plan still open (proposed), if any. */
      open: async (): Promise<PlanRow | null> => {
        const [r] = await db.all<Record<string, unknown>>(
          "SELECT * FROM plan_proposals WHERE status = 'proposed' ORDER BY created_at DESC LIMIT 1",
        );
        return r ? planRow(r) : null;
      },
      setCampaigns: async (planId: string, campaigns: unknown[]): Promise<void> => {
        await db.run("UPDATE plan_proposals SET campaigns = ? WHERE plan_id = ?", [
          j(campaigns),
          planId,
        ]);
      },
      setStatus: async (
        planId: string,
        status: PlanRow["status"],
        at: string | null,
      ): Promise<void> => {
        await db.run("UPDATE plan_proposals SET status = ?, decided_at = ? WHERE plan_id = ?", [
          status,
          at,
          planId,
        ]);
      },
    },
    rejections: {
      add: async (r: {
        cell_id: string;
        offer_id: string;
        rejected_at: string;
        data_hash: string;
        plan_id: string | null;
        synthetic: boolean;
      }): Promise<void> => {
        await db.run(
          `INSERT INTO cell_rejections (cell_id, offer_id, rejected_at, data_hash, plan_id, synthetic)
           VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT DO NOTHING`,
          [r.cell_id, r.offer_id, r.rejected_at, r.data_hash, r.plan_id, b(r.synthetic)],
        );
      },
      /** Rejections of this cell × offer at or after `since`, newest first. */
      since: async (
        cellId: string,
        offerId: string,
        since: string,
      ): Promise<{ rejected_at: string; data_hash: string }[]> =>
        db.all<{ rejected_at: string; data_hash: string }>(
          `SELECT rejected_at, data_hash FROM cell_rejections
           WHERE cell_id = ? AND offer_id = ? AND rejected_at >= ? ORDER BY rejected_at DESC`,
          [cellId, offerId, since],
        ),
    },
    cellRuns: {
      start: async (r: {
        run_id: string;
        cell_id: string;
        max_cost_gbp: number;
        synthetic: boolean;
        status?: CellRunStatus;
        error?: string | null;
      }): Promise<void> => {
        await db.run(
          `INSERT INTO market_cell_runs (run_id, cell_id, status, max_cost_gbp, error, synthetic, started_at)
           VALUES (?, ?, ?, ?, ?, ?, ?) ON CONFLICT (run_id, cell_id) DO NOTHING`,
          [
            r.run_id,
            r.cell_id,
            r.status ?? "validated",
            r.max_cost_gbp,
            r.error ?? null,
            b(r.synthetic),
            now(),
          ],
        );
      },
      update: async (
        runId: string,
        cellId: string,
        patch: Partial<
          Pick<
            CellRun,
            | "status"
            | "provider_job_id"
            | "effect_key"
            | "rows"
            | "with_email"
            | "cost_gbp"
            | "data_hash"
            | "error"
            | "finished_at"
          >
        >,
      ): Promise<void> => {
        const cols = Object.keys(patch);
        if (!cols.length) return;
        await db.run(
          `UPDATE market_cell_runs SET ${cols.map((c) => `${c} = ?`).join(", ")} WHERE run_id = ? AND cell_id = ?`,
          [...cols.map((c) => (patch as Record<string, SqlValue>)[c] ?? null), runId, cellId],
        );
      },
      get: async (runId: string, cellId: string): Promise<CellRun | null> => {
        const [r] = await db.all(
          "SELECT * FROM market_cell_runs WHERE run_id = ? AND cell_id = ?",
          [runId, cellId],
        );
        return r ? runRow(r) : null;
      },
      /** Runs not finished yet: validated (nothing started), started or polling (a provider job exists). */
      inFlight: async (): Promise<CellRun[]> =>
        (
          await db.all(
            "SELECT * FROM market_cell_runs WHERE status IN ('validated', 'started', 'polling') ORDER BY started_at, run_id, cell_id",
          )
        ).map(runRow),
      /**
       * Cancels one unfinished run (Archie, 2026-12-09: End Phase 8). Only status, error and finished_at
       * change: rows, cost and the provider job id it recorded are kept. A finished run is left alone.
       */
      cancel: async (runId: string, cellId: string, reason: string, at: string): Promise<void> => {
        await db.run(
          `UPDATE market_cell_runs SET status = 'cancelled', error = ?, finished_at = ?
           WHERE run_id = ? AND cell_id = ? AND status IN ('validated', 'started', 'polling')`,
          [reason, at, runId, cellId],
        );
      },
      forCell: async (cellId: string): Promise<CellRun[]> =>
        (
          await db.all(
            "SELECT * FROM market_cell_runs WHERE cell_id = ? ORDER BY started_at DESC, run_id DESC",
            [cellId],
          )
        ).map(runRow),
      /**
       * What the mapping budget has used: settled cost of finished runs, plus the full cap of runs still
       * in flight (their cost isn't known until they settle). Synthetic runs never count.
       */
      budgetUsed: async (): Promise<{ spent: number; in_flight: number }> => {
        // A cancelled run counts at its full cap (or its recorded cost if higher): once cancelled we stop
        // watching the provider's job, so we can't see what it finally charged. Never under-count money.
        const [r] = await db.all<{ spent: number; in_flight: number }>(
          `SELECT COALESCE(SUM(CASE WHEN status IN ('done', 'failed') THEN cost_gbp
                                    WHEN status = 'cancelled' THEN MAX(cost_gbp, max_cost_gbp)
                                    ELSE 0 END), 0) AS spent,
                  COALESCE(SUM(CASE WHEN status IN ('started', 'polling') THEN max_cost_gbp ELSE 0 END), 0) AS in_flight
           FROM market_cell_runs WHERE synthetic = 0`,
        );
        return { spent: Number(r?.spent ?? 0), in_flight: Number(r?.in_flight ?? 0) };
      },
    },
    contacts: {
      /**
       * Insert contacts; a business's same address twice keeps the first (UNIQUE business_id, email).
       * A contact matching an erasure entry (their email, or their name at that business) is never stored:
       * an erased person can't be re-found. Returns how many were dropped for that reason.
       */
      putMany: async (all: Contact[]): Promise<number> => {
        const erased = await erasedAmong(db, erasure, all);
        const rows = all.filter((_, i) => !erased.has(i));
        if (!rows.length) return erased.size;
        await db.batch(
          rows.map((c) =>
            insert(
              "contacts",
              {
                contact_id: c.contact_id,
                business_id: c.business_id,
                kind: c.kind,
                email: c.email,
                email_verified: c.email_verified,
                verifier_source_id: c.verifier_source_id,
                name: c.name,
                title: c.title,
                recipient_type: c.recipient_type,
                source_id: c.source_id,
                lane: c.lane,
                confidence: c.confidence,
                market: c.market,
                region: c.region,
                fetched_at: c.fetched_at,
                synthetic: b(c.synthetic),
                provider: c.provider ?? null,
                tool_id: c.tool_id ?? null,
                provider_verified:
                  c.provider_verified === undefined || c.provider_verified === null
                    ? null
                    : b(c.provider_verified),
                verified_at: c.verified_at ?? null,
                verify_result: c.verify_result ?? null,
              },
              "ON CONFLICT DO NOTHING",
            ),
          ),
        );
        return erased.size;
      },
      /**
       * Records verify_email@1's answer on a contact (outbound Phase 5). The raw NeverBounce code is kept;
       * email_verified is its send-rule reading: only `valid` is valid, catch-all is risky.
       */
      setVerification: async (
        contactId: string,
        v: {
          result: "valid" | "invalid" | "disposable" | "catchall" | "unknown";
          at: string;
          source_id: string;
        },
      ): Promise<void> => {
        const reading =
          v.result === "valid"
            ? "valid"
            : v.result === "catchall"
              ? "risky"
              : v.result === "unknown"
                ? "unknown"
                : "invalid";
        await db.run(
          `UPDATE contacts SET verify_result = ?, verified_at = ?, email_verified = ?, verifier_source_id = ?
           WHERE contact_id = ?`,
          [v.result, v.at, reading, v.source_id, contactId],
        );
      },
      /** Email addresses held for these businesses (for the suppression check). */
      emailsFor: async (
        businessIds: string[],
      ): Promise<{ business_id: string; email: string }[]> => {
        const out: { business_id: string; email: string }[] = [];
        for (const part of chunks(businessIds))
          out.push(
            ...(await db.all<{ business_id: string; email: string }>(
              `SELECT business_id, email FROM contacts WHERE email IS NOT NULL
                 AND business_id IN (${part.map(() => "?").join(", ")})`,
              part,
            )),
          );
        return out;
      },
      forBusiness: async (businessId: string): Promise<Contact[]> =>
        (
          await db.all<Record<string, unknown>>(
            "SELECT * FROM contacts WHERE business_id = ? ORDER BY contact_id",
            [businessId],
          )
        ).map((r) => ({
          contact_id: r.contact_id as string,
          business_id: r.business_id as string,
          kind: r.kind as Contact["kind"],
          email: (r.email as string | null) ?? null,
          email_verified: r.email_verified as Contact["email_verified"],
          verifier_source_id: (r.verifier_source_id as string | null) ?? null,
          name: (r.name as string | null) ?? null,
          title: (r.title as string | null) ?? null,
          recipient_type: r.recipient_type as Contact["recipient_type"],
          source_id: r.source_id as string,
          lane: r.lane as Contact["lane"],
          confidence: Number(r.confidence),
          market: r.market as Market,
          region: (r.region as Contact["region"]) ?? null,
          fetched_at: r.fetched_at as string,
          synthetic: Number(r.synthetic) === 1,
          provider: (r.provider as string | null) ?? null,
          tool_id: (r.tool_id as string | null) ?? null,
          provider_verified:
            r.provider_verified === null || r.provider_verified === undefined
              ? null
              : Number(r.provider_verified) === 1,
          verified_at: (r.verified_at as string | null) ?? null,
          verify_result: (r.verify_result as Contact["verify_result"]) ?? null,
        })),
    },
    cellMembers: {
      /** Insert or refresh members: the first sighting is kept, the latest attributes replace older ones. */
      upsertMany: async (rows: CellMember[]): Promise<void> => {
        if (!rows.length) return;
        await db.batch(
          rows.map((m) =>
            insert(
              "cell_members",
              {
                cell_id: m.cell_id,
                business_id: m.business_id,
                market: m.market,
                placed_by: m.placed_by,
                registry_match: b(m.registry_match),
                recipient_type: m.recipient_type,
                rating: m.rating,
                review_count: m.review_count,
                has_website: b(m.has_website),
                domain: m.domain,
                has_email: b(m.has_email),
                free_mail: b(m.free_mail),
                claimed: m.claimed === null ? null : b(m.claimed),
                business_status: m.business_status,
                first_run_id: m.first_run_id,
                last_run_id: m.last_run_id,
                first_seen_at: m.first_seen_at,
                last_seen_at: m.last_seen_at,
                synthetic: b(m.synthetic),
              },
              `ON CONFLICT (cell_id, business_id) DO UPDATE SET placed_by = excluded.placed_by,
                 registry_match = excluded.registry_match, recipient_type = excluded.recipient_type,
                 rating = excluded.rating, review_count = excluded.review_count,
                 has_website = excluded.has_website, domain = excluded.domain, has_email = excluded.has_email,
                 free_mail = excluded.free_mail, claimed = excluded.claimed,
                 business_status = excluded.business_status, last_run_id = excluded.last_run_id,
                 last_seen_at = excluded.last_seen_at`,
            ),
          ),
        );
      },
      forCell: async (cellId: string): Promise<CellMember[]> =>
        (
          await db.all("SELECT * FROM cell_members WHERE cell_id = ? ORDER BY business_id", [
            cellId,
          ])
        ).map(memberRow),
      forBusiness: async (businessId: string): Promise<CellMember[]> =>
        (
          await db.all("SELECT * FROM cell_members WHERE business_id = ? ORDER BY cell_id", [
            businessId,
          ])
        ).map(memberRow),
    },
  };
}

export type OutboundStorage = ReturnType<typeof outboundStorage>;
