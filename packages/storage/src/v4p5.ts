import type { SqlDriver, SqlStatement } from "./driver.ts";

/**
 * v4 Phase 5 (core database, migration 0039): the weekly portfolio allocator's runs and the autonomy
 * ladder (one rung per node per opportunity, with its history). The maths is in `@ae/opportunity`
 * (`allocate.ts`, `portfolio.ts`, `ladder.ts`); this only stores and reads.
 */
export type Rung = "R0" | "D1" | "S2" | "V3";

export interface AllocationRunRow {
  run_id: string;
  week: string;
  mode: "advisory" | "applied";
  total_gbp: number;
  split: unknown;
  inputs_hash: string;
  seed: string;
  decision_id: string | null;
  synthetic: boolean;
  created_at: string;
}

export interface NodeRungRow {
  opportunity_id: string;
  version: number;
  node_id: string;
  rung: Rung;
  since: string;
  reason: string;
  synthetic: boolean;
}

export interface NodeRungEventRow {
  event_id: string;
  opportunity_id: string;
  version: number;
  node_id: string;
  from_rung: Rung;
  to_rung: Rung;
  direction: "promote" | "demote";
  reason: string;
  evidence: Record<string, unknown>;
  approval_id: string | null;
  synthetic: boolean;
  at: string;
}

const parse = <T>(s: unknown, fallback: T): T => {
  try {
    return s == null ? fallback : (JSON.parse(String(s)) as T);
  } catch {
    return fallback;
  }
};
const b = (x: unknown) => Number(x) === 1;

export function v4P5Storage(db: SqlDriver) {
  const toRun = (r: Record<string, unknown>): AllocationRunRow => ({
    run_id: r.run_id as string,
    week: r.week as string,
    mode: r.mode as AllocationRunRow["mode"],
    total_gbp: Number(r.total_gbp),
    split: parse(r.split, null),
    inputs_hash: r.inputs_hash as string,
    seed: r.seed as string,
    decision_id: (r.decision_id as string | null) ?? null,
    synthetic: b(r.synthetic),
    created_at: r.created_at as string,
  });
  const toRung = (r: Record<string, unknown>): NodeRungRow => ({
    opportunity_id: r.opportunity_id as string,
    version: Number(r.version),
    node_id: r.node_id as string,
    rung: r.rung as Rung,
    since: r.since as string,
    reason: r.reason as string,
    synthetic: b(r.synthetic),
  });
  return {
    allocations: {
      /** One run per week (and per synthetic world): a second add for the same week changes nothing. */
      add: async (x: Omit<AllocationRunRow, "created_at"> & { created_at: string }) => {
        const r = await db.run(
          `INSERT INTO allocation_runs (run_id, week, mode, total_gbp, split, inputs_hash, seed, decision_id,
             synthetic, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT (week, synthetic) DO NOTHING`,
          [
            x.run_id,
            x.week,
            x.mode,
            x.total_gbp,
            JSON.stringify(x.split),
            x.inputs_hash,
            x.seed,
            x.decision_id,
            x.synthetic ? 1 : 0,
            x.created_at,
          ],
        );
        return r.changes > 0;
      },
      forWeek: async (week: string, synthetic = false) => {
        const [r] = await db.all("SELECT * FROM allocation_runs WHERE week = ? AND synthetic = ?", [
          week,
          synthetic ? 1 : 0,
        ]);
        return r ? toRun(r) : null;
      },
      /** The latest run before a week (last week's split: the weekly card's safe default). */
      before: async (week: string, synthetic = false) => {
        const [r] = await db.all(
          "SELECT * FROM allocation_runs WHERE week < ? AND synthetic = ? ORDER BY week DESC LIMIT 1",
          [week, synthetic ? 1 : 0],
        );
        return r ? toRun(r) : null;
      },
      setDecision: async (runId: string, decisionId: string) => {
        await db.run("UPDATE allocation_runs SET decision_id = ? WHERE run_id = ?", [
          decisionId,
          runId,
        ]);
      },
      setMode: async (runId: string, mode: AllocationRunRow["mode"]) => {
        await db.run("UPDATE allocation_runs SET mode = ? WHERE run_id = ?", [mode, runId]);
      },
    },
    nodeRungs: {
      get: async (opportunityId: string, version: number, nodeId: string) => {
        const [r] = await db.all(
          "SELECT * FROM node_autonomy WHERE opportunity_id = ? AND version = ? AND node_id = ?",
          [opportunityId, version, nodeId],
        );
        return r ? toRung(r) : null;
      },
      forOpportunity: async (opportunityId: string, version: number) =>
        (
          await db.all(
            "SELECT * FROM node_autonomy WHERE opportunity_id = ? AND version = ? ORDER BY node_id",
            [opportunityId, version],
          )
        ).map(toRung),
      /** Moves a node to a rung and records the step, in one batch (never one without the other). */
      move: async (x: {
        event_id: string;
        opportunity_id: string;
        version: number;
        node_id: string;
        from_rung: Rung;
        to_rung: Rung;
        direction: "promote" | "demote" | "init";
        reason: string;
        evidence: Record<string, unknown>;
        approval_id: string | null;
        synthetic: boolean;
        at: string;
      }) => {
        const stmts: SqlStatement[] = [
          {
            sql: `INSERT INTO node_autonomy (opportunity_id, version, node_id, rung, since, reason, synthetic)
                  VALUES (?, ?, ?, ?, ?, ?, ?)
                  ON CONFLICT (opportunity_id, version, node_id)
                  DO UPDATE SET rung = excluded.rung, since = excluded.since, reason = excluded.reason`,
            params: [
              x.opportunity_id,
              x.version,
              x.node_id,
              x.to_rung,
              x.at,
              x.reason,
              x.synthetic ? 1 : 0,
            ],
          },
        ];
        if (x.direction !== "init")
          stmts.push({
            sql: `INSERT INTO node_autonomy_events (event_id, opportunity_id, version, node_id, from_rung, to_rung,
                    direction, reason, evidence, approval_id, synthetic, at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
            params: [
              x.event_id,
              x.opportunity_id,
              x.version,
              x.node_id,
              x.from_rung,
              x.to_rung,
              x.direction,
              x.reason,
              JSON.stringify(x.evidence),
              x.approval_id,
              x.synthetic ? 1 : 0,
              x.at,
            ],
          });
        await db.batch(stmts);
      },
      events: async (opportunityId: string, version: number, nodeId?: string) =>
        (
          await db.all(
            `SELECT * FROM node_autonomy_events WHERE opportunity_id = ? AND version = ?${
              nodeId ? " AND node_id = ?" : ""
            } ORDER BY at, event_id`,
            nodeId ? [opportunityId, version, nodeId] : [opportunityId, version],
          )
        ).map(
          (r): NodeRungEventRow => ({
            event_id: r.event_id as string,
            opportunity_id: r.opportunity_id as string,
            version: Number(r.version),
            node_id: r.node_id as string,
            from_rung: r.from_rung as Rung,
            to_rung: r.to_rung as Rung,
            direction: r.direction as NodeRungEventRow["direction"],
            reason: r.reason as string,
            evidence: parse(r.evidence, {}),
            approval_id: (r.approval_id as string | null) ?? null,
            synthetic: b(r.synthetic),
            at: r.at as string,
          }),
        ),
    },
    /** One asset by kind and ref (the reuse bonus looks up what an opportunity would reuse). */
    assetByRef: async (kind: string, ref: string) => {
      const [r] = await db.all(
        "SELECT kind, ref, created_by_opportunity_id, synthetic FROM assets WHERE kind = ? AND ref = ? AND status = 'active'",
        [kind, ref],
      );
      return r
        ? {
            kind: r.kind as string,
            ref: r.ref as string,
            created_by_opportunity_id: (r.created_by_opportunity_id as string | null) ?? null,
            synthetic: b(r.synthetic),
          }
        : null;
    },
  };
}
export type V4P5Storage = ReturnType<typeof v4P5Storage>;
