import type {
  AgentAction,
  AgentActionRow,
  AgentReason,
  MissionStep,
  OpportunityRow,
} from "@ae/contracts";
import type { SqlDriver, SqlValue } from "./driver.ts";
import { opportunityRow } from "./v4.ts";

/**
 * Missions plan M0 (brain/build-reports/os-missions-plan.md): sector and place on every company
 * (facts `entities`), and the live feed of agent actions (telemetry `agent_actions`). Each SQL string
 * touches one store only (placement.ts).
 */

/** Sector and place of one business (v4 `businesses`, every market). */
export interface SectorPlaceRow {
  business_id: string;
  sector: string;
  /** system:version:code of the deciding industry code (null when unclassified). */
  sector_source: string | null;
  sector_lane: "open" | "paid_own_use" | "licensed";
  sector_map_version: number;
  place: string | null;
  place_kind: "borough" | "county" | null;
  /** UK LAD or US 5-digit county FIPS. */
  place_code: string | null;
  place_source: string | null;
  approximate: boolean;
}

/** A business still to classify, with its UK inputs when it's a Companies House company. */
export interface SectorPlacePending {
  business_id: string;
  market: "UK" | "US";
  /** UK: the company's SIC 2007 codes and registered-office LAD (from `entities`); US: empty. */
  sic_codes: string[];
  lad_code: string | null;
}

export interface SectorPlaceCoverage {
  total: number;
  with_sector: number;
  /** Known industry: a mission sector or "other" (excludes "unclassified"). */
  classified: number;
  unclassified: number;
  with_place: number;
  approximate_place: number;
  by_sector: Record<string, number>;
}

const parseCodes = (v: unknown): string[] => {
  if (typeof v !== "string" || v === "") return [];
  try {
    const x = JSON.parse(v);
    return Array.isArray(x) ? x.map(String) : [];
  } catch {
    return [];
  }
};

const toAction = (r: Record<string, unknown>): AgentActionRow => ({
  seq: Number(r.seq),
  action_id: r.action_id as string,
  at: r.at as string,
  run_id: (r.run_id as string | null) ?? null,
  graph_id: (r.graph_id as string | null) ?? null,
  node_id: (r.node_id as string | null) ?? null,
  task_id: (r.task_id as string | null) ?? null,
  mission_id: (r.mission_id as string | null) ?? null,
  mission_kind: (r.mission_kind as AgentAction["mission_kind"]) ?? null,
  entity_id: (r.entity_id as string | null) ?? null,
  step: r.step as MissionStep,
  agent: r.agent as string,
  phase: r.phase as AgentAction["phase"],
  action: r.action as string,
  reasons: (() => {
    try {
      return JSON.parse((r.reasons as string) || "[]") as AgentReason[];
    } catch {
      return [];
    }
  })(),
  quote_ref: (r.quote_ref as string | null) ?? null,
  cost_gbp: Number(r.cost_gbp ?? 0),
  synthetic: Number(r.synthetic) === 1,
  dry_run: Number(r.dry_run) === 1,
});

export interface MissionStageRow {
  stage: string;
  entered_at: string;
  exited_at: string | null;
  cap_gbp: number;
  spent_gbp: number;
}

export interface MissionMoney {
  /** Real spend: live mode, not dry run. */
  real_gbp: number;
  /** Spend that only happened in dry run or a sandbox (shown, never counted as real). */
  simulated_gbp: number;
  /** Real spend by graph node. */
  by_node: Record<string, number>;
}

const parseObj = (v: unknown): Record<string, unknown> => {
  if (typeof v !== "string" || v === "") return {};
  try {
    const x = JSON.parse(v);
    return x && typeof x === "object" ? (x as Record<string, unknown>) : {};
  } catch {
    return {};
  }
};

export function osStorage(db: SqlDriver) {
  return {
    /** Core reads the mission read model needs (v4 portfolio, money). One store per query. */
    missionReads: {
      /** The latest version of every opportunity in one of these statuses. */
      opportunities: async (statuses: string[]): Promise<OpportunityRow[]> => {
        if (!statuses.length) return [];
        return (
          await db.all<Record<string, unknown>>(
            `SELECT o.* FROM opportunities o
             WHERE o.status IN (${statuses.map(() => "?").join(", ")})
               AND o.version = (SELECT MAX(version) FROM opportunities x WHERE x.opportunity_id = o.opportunity_id)
             ORDER BY o.created_at, o.opportunity_id`,
            statuses,
          )
        ).map(opportunityRow);
      },
      problemStatement: async (problemId: string): Promise<string | null> =>
        ((
          await db.all<{ statement: string }>(
            "SELECT statement FROM problems WHERE problem_id = ?",
            [problemId],
          )
        )[0]?.statement as string | undefined) ?? null,
      segment: async (
        segmentId: string,
      ): Promise<{ region: string | null; filters: Record<string, unknown> } | null> => {
        const r = (
          await db.all<Record<string, unknown>>(
            "SELECT region, filters FROM segments WHERE segment_id = ?",
            [segmentId],
          )
        )[0];
        return r
          ? { region: (r.region as string | null) ?? null, filters: parseObj(r.filters) }
          : null;
      },
      stages: async (opportunityId: string, version: number): Promise<MissionStageRow[]> =>
        (
          await db.all<Record<string, unknown>>(
            `SELECT stage, entered_at, exited_at, cap_gbp, spent_gbp FROM opportunity_stages
             WHERE opportunity_id = ? AND version = ? ORDER BY entered_at`,
            [opportunityId, version],
          )
        ).map((r) => ({
          stage: r.stage as string,
          entered_at: r.entered_at as string,
          exited_at: (r.exited_at as string | null) ?? null,
          cap_gbp: Number(r.cap_gbp),
          spent_gbp: Number(r.spent_gbp),
        })),
      /** Spend recorded against a mission (cost_events.opportunity_id carries the mission id). */
      spend: async (missionId: string): Promise<MissionMoney> => {
        const rows = await db.all<Record<string, unknown>>(
          `SELECT node_id, (mode = 'live' AND dry_run = 0) AS real, SUM(amount_gbp) AS s
           FROM cost_events WHERE opportunity_id = ? GROUP BY node_id, real`,
          [missionId],
        );
        const out: MissionMoney = { real_gbp: 0, simulated_gbp: 0, by_node: {} };
        for (const r of rows) {
          const amount = Number(r.s ?? 0);
          if (Number(r.real) === 1) {
            out.real_gbp += amount;
            const node = (r.node_id as string | null) ?? "_";
            out.by_node[node] = (out.by_node[node] ?? 0) + amount;
          } else out.simulated_gbp += amount;
        }
        return out;
      },
      /** Real (not test-mode) revenue against a mission: in total and since a date. */
      revenue: async (
        missionId: string,
        sinceIso: string,
      ): Promise<{ total: number; since: number }> => {
        const r = (
          await db.all<Record<string, unknown>>(
            `SELECT COALESCE(SUM(amount_gbp), 0) AS total,
                    COALESCE(SUM(CASE WHEN at >= ? THEN amount_gbp ELSE 0 END), 0) AS since
             FROM revenue_events WHERE opportunity_id = ? AND test_mode = 0`,
            [sinceIso, missionId],
          )
        )[0];
        return { total: Number(r?.total ?? 0), since: Number(r?.since ?? 0) };
      },
    },

    sectorPlace: {
      /**
       * Businesses the backfill still has to do: no sector yet, or set by an older map version. Keyset
       * paging by business_id, so a stopped run resumes where it left off and a re-run finds nothing.
       * UK rows bring their Companies House inputs from `entities` (same store, indexed join).
       */
      pending: async (
        mapVersion: number,
        afterId: string,
        limit: number,
        o: { market?: "UK" | "US" } = {},
      ): Promise<SectorPlacePending[]> =>
        (
          await db.all<Record<string, unknown>>(
            `SELECT b.business_id, b.market, e.sic_codes, e.lad_code FROM businesses b
             LEFT JOIN entities e ON b.market = 'UK'
               AND e.entity_id IN (substr(b.business_id, 7), lower(substr(b.business_id, 7)))
             WHERE b.business_id > ? AND b.merged_into IS NULL
               AND (b.sector IS NULL OR b.sector_map_version IS NULL OR b.sector_map_version < ?)
               ${o.market ? "AND b.market = ?" : ""}
             ORDER BY b.business_id LIMIT ?`,
            o.market ? [afterId, mapVersion, o.market, limit] : [afterId, mapVersion, limit],
          )
        ).map((r) => ({
          business_id: r.business_id as string,
          market: r.market as "UK" | "US",
          sic_codes: parseCodes(r.sic_codes),
          lad_code: (r.lad_code as string | null) ?? null,
        })),
      /**
       * Every Companies House company's inputs, straight from `entities` (read only), paged by id. The
       * dry-run comparison with M0 uses it, so it works before any business row exists.
       */
      ukInputs: async (
        afterId: string,
        limit: number,
      ): Promise<{ entity_id: string; sic_codes: string[]; lad_code: string | null }[]> =>
        (
          await db.all<Record<string, unknown>>(
            "SELECT entity_id, sic_codes, lad_code FROM entities WHERE entity_id > ? ORDER BY entity_id LIMIT ?",
            [afterId, limit],
          )
        ).map((r) => ({
          entity_id: r.entity_id as string,
          sic_codes: parseCodes(r.sic_codes),
          lad_code: (r.lad_code as string | null) ?? null,
        })),
      /** Writes sector and place (idempotent: the same input writes the same row). */
      setMany: async (rows: SectorPlaceRow[]): Promise<void> => {
        if (!rows.length) return;
        await db.batch(
          rows.map((r) => ({
            sql: `UPDATE businesses SET sector = ?, sector_source = ?, sector_lane = ?, sector_map_version = ?,
                    place = ?, place_kind = ?, place_code = ?, place_source = ?, place_approximate = ?
                  WHERE business_id = ?`,
            params: [
              r.sector,
              r.sector_source,
              r.sector_lane,
              r.sector_map_version,
              r.place,
              r.place_kind,
              r.place_code,
              r.place_source,
              r.approximate ? 1 : 0,
              r.business_id,
            ] as SqlValue[],
          })),
        );
      },
      get: async (businessId: string): Promise<SectorPlaceRow | null> => {
        const r = (
          await db.all<Record<string, unknown>>(
            `SELECT business_id, sector, sector_source, sector_lane, sector_map_version, place, place_kind,
               place_code, place_source, place_approximate FROM businesses WHERE business_id = ?`,
            [businessId],
          )
        )[0];
        if (!r || r.sector == null) return null;
        return {
          business_id: r.business_id as string,
          sector: r.sector as string,
          sector_source: (r.sector_source as string | null) ?? null,
          sector_lane: r.sector_lane as SectorPlaceRow["sector_lane"],
          sector_map_version: Number(r.sector_map_version),
          place: (r.place as string | null) ?? null,
          place_kind: (r.place_kind as SectorPlaceRow["place_kind"]) ?? null,
          place_code: (r.place_code as string | null) ?? null,
          place_source: (r.place_source as string | null) ?? null,
          approximate: Number(r.place_approximate) === 1,
        };
      },
      coverage: async (o: { market?: "UK" | "US" } = {}): Promise<SectorPlaceCoverage> => {
        const where = o.market
          ? "WHERE merged_into IS NULL AND market = ?"
          : "WHERE merged_into IS NULL";
        const args: SqlValue[] = o.market ? [o.market] : [];
        const t = (
          await db.all<Record<string, unknown>>(
            `SELECT COUNT(*) AS total, COUNT(sector) AS with_sector,
               SUM(CASE WHEN sector = 'unclassified' THEN 1 ELSE 0 END) AS unclassified,
               COUNT(place) AS with_place, SUM(place_approximate) AS approximate
             FROM businesses ${where}`,
            args,
          )
        )[0];
        const by = await db.all<Record<string, unknown>>(
          `SELECT sector, COUNT(*) AS n FROM businesses ${where} AND sector IS NOT NULL GROUP BY sector ORDER BY sector`,
          args,
        );
        const withSector = Number(t?.with_sector ?? 0);
        const unclassified = Number(t?.unclassified ?? 0);
        return {
          total: Number(t?.total ?? 0),
          with_sector: withSector,
          classified: withSector - unclassified,
          unclassified,
          with_place: Number(t?.with_place ?? 0),
          approximate_place: Number(t?.approximate ?? 0),
          by_sector: Object.fromEntries(by.map((r) => [r.sector as string, Number(r.n)])),
        };
      },
    },

    agentActions: {
      /** Append only. A repeated action_id is ignored (a retried writer can't double a row). */
      append: async (a: AgentAction): Promise<void> => {
        await db.run(
          `INSERT INTO agent_actions (action_id, at, run_id, graph_id, node_id, task_id, mission_id, mission_kind,
             entity_id, step, agent, phase, action, reasons, quote_ref, cost_gbp, synthetic, dry_run)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT (action_id) DO NOTHING`,
          [
            a.action_id,
            a.at,
            a.run_id,
            a.graph_id,
            a.node_id,
            a.task_id,
            a.mission_id,
            a.mission_kind,
            a.entity_id,
            a.step,
            a.agent,
            a.phase,
            a.action,
            JSON.stringify(a.reasons),
            a.quote_ref,
            a.cost_gbp,
            a.synthetic ? 1 : 0,
            a.dry_run ? 1 : 0,
          ],
        );
      },
      /** The feed after a cursor, oldest first (what /api/live streams). */
      since: async (
        afterSeq: number,
        limit: number,
        o: { includeSynthetic?: boolean } = {},
      ): Promise<AgentActionRow[]> =>
        (
          await db.all<Record<string, unknown>>(
            `SELECT * FROM agent_actions WHERE seq > ? ${o.includeSynthetic ? "" : "AND synthetic = 0"} ORDER BY seq LIMIT ?`,
            [afterSeq, limit],
          )
        ).map(toAction),
      /** The newest rows, newest first (the ticker's first paint and the polling fallback's start). */
      latest: async (
        limit: number,
        o: { includeSynthetic?: boolean; missionId?: string } = {},
      ): Promise<AgentActionRow[]> => {
        const where = [o.includeSynthetic ? "1 = 1" : "synthetic = 0"];
        const params: SqlValue[] = [];
        if (o.missionId) {
          where.push("mission_id = ?");
          params.push(o.missionId);
        }
        return (
          await db.all<Record<string, unknown>>(
            `SELECT * FROM agent_actions WHERE ${where.join(" AND ")} ORDER BY seq DESC LIMIT ?`,
            [...params, limit],
          )
        ).map(toAction);
      },
      /**
       * Actions in progress: a start since `sinceIso` with no end or fail for the same run and node.
       * This one rule drives the live count, the pulses and the ticker (plan §2.5).
       */
      open: async (
        sinceIso: string,
        o: { includeSynthetic?: boolean } = {},
      ): Promise<AgentActionRow[]> =>
        (
          await db.all<Record<string, unknown>>(
            `SELECT s.* FROM agent_actions s
             WHERE s.phase = 'start' AND s.at >= ? ${o.includeSynthetic ? "" : "AND s.synthetic = 0"}
               AND NOT EXISTS (
                 SELECT 1 FROM agent_actions e
                 WHERE e.phase IN ('end', 'fail') AND e.seq > s.seq
                   AND COALESCE(e.run_id, '') = COALESCE(s.run_id, '')
                   AND COALESCE(e.node_id, '') = COALESCE(s.node_id, '')
                   AND COALESCE(e.task_id, '') = COALESCE(s.task_id, '')
                   AND COALESCE(e.entity_id, '') = COALESCE(s.entity_id, ''))
             ORDER BY s.seq DESC`,
            [sinceIso],
          )
        ).map(toAction),
      lastSeq: async (): Promise<number> =>
        Number(
          (await db.all<{ n: number | null }>("SELECT MAX(seq) AS n FROM agent_actions"))[0]?.n ??
            0,
        ),
      /** Retention (plan §2.5: 30 days). Returns rows removed. */
      prune: async (beforeIso: string): Promise<number> => {
        const before = Number(
          (
            await db.all<{ n: number }>("SELECT COUNT(*) AS n FROM agent_actions WHERE at < ?", [
              beforeIso,
            ])
          )[0]?.n ?? 0,
        );
        await db.run("DELETE FROM agent_actions WHERE at < ?", [beforeIso]);
        return before;
      },
    },
  };
}

export type OsStorage = ReturnType<typeof osStorage>;
