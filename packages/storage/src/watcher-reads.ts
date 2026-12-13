import type { SqlDriver, SqlValue } from "./driver.ts";

/**
 * Core build Phase 5 (core database): the plain, read-only queries behind the watcher's 15-minute
 * checks. Nothing here writes. Every query is bounded by time or count, so a tick stays cheap.
 * `includeSynthetic` is true only in the sandbox; live checks never look at simulator rows (rule 10).
 */
export interface WatcherRunRow {
  run_id: string;
  graph_id: string;
  status: string;
  agent: string | null;
  ticket_id: string | null;
  started_at: string;
  ended_at: string | null;
  error: string | null;
}
export interface WatcherSendRow {
  touch_id: string;
  opportunity_id: string;
  version: number;
  inbox_id: string | null;
  sent_at: string;
}
export interface WatcherReplyRow {
  reply_id: string;
  touch_id: string | null;
  opportunity_id: string | null;
  version: number | null;
  inbox_id: string | null;
  class: string;
  received_at: string;
}

const syn = (include: boolean, col = "synthetic") => (include ? "1 = 1" : `${col} = 0`);

export function watcherReadStorage(db: SqlDriver) {
  const runs = async (where: string, args: SqlValue[]) =>
    (
      await db.all(
        `SELECT run_id, graph_id, status, agent, ticket_id, started_at, ended_at, error
           FROM graph_runs WHERE ${where} ORDER BY started_at LIMIT 500`,
        args,
      )
    ).map(
      (r): WatcherRunRow => ({
        run_id: r.run_id as string,
        graph_id: r.graph_id as string,
        status: r.status as string,
        agent: (r.agent as string | null) ?? null,
        ticket_id: (r.ticket_id as string | null) ?? null,
        started_at: r.started_at as string,
        ended_at: (r.ended_at as string | null) ?? null,
        error: (r.error as string | null) ?? null,
      }),
    );
  return {
    watcherReads: {
      /** Live runs still marked running that started before `before`. */
      runningSince: (before: string, includeSynthetic = false) =>
        runs(
          `mode = 'live' AND status = 'running' AND started_at < ? AND ${syn(includeSynthetic)}`,
          [before],
        ),
      /** Live runs that failed since `since`. */
      failedSince: (since: string, includeSynthetic = false) =>
        runs(`mode = 'live' AND status = 'failed' AND ended_at >= ? AND ${syn(includeSynthetic)}`, [
          since,
        ]),
      /** How long finished live runs took, per agent (the newest 500), for the stalled-run limit. */
      finishedDurations: async (
        includeSynthetic = false,
      ): Promise<{ agent: string | null; ms: number }[]> =>
        (
          await db.all(
            `SELECT agent, started_at, ended_at FROM graph_runs
              WHERE mode = 'live' AND status = 'done' AND ended_at IS NOT NULL AND ${syn(includeSynthetic)}
              ORDER BY ended_at DESC LIMIT 500`,
          )
        ).map((r) => ({
          agent: (r.agent as string | null) ?? null,
          ms: Date.parse(r.ended_at as string) - Date.parse(r.started_at as string),
        })),
      /** Real sends (not dry run, not holdout-hidden) since `since`, oldest first. */
      sendsSince: async (since: string, includeSynthetic = false): Promise<WatcherSendRow[]> =>
        (
          await db.all(
            `SELECT touch_id, opportunity_id, version, inbox_id, sent_at FROM touches
              WHERE sent_at IS NOT NULL AND sent_at >= ? AND (dry_run = 0 OR ${includeSynthetic ? 1 : 0} = 1)
                AND ${syn(includeSynthetic)}
              ORDER BY sent_at, touch_id LIMIT 20000`,
            [since],
          )
        ).map((r) => ({
          touch_id: r.touch_id as string,
          opportunity_id: r.opportunity_id as string,
          version: Number(r.version),
          inbox_id: (r.inbox_id as string | null) ?? null,
          sent_at: r.sent_at as string,
        })),
      /** Replies (with the touch's campaign) since `since`, oldest first. */
      repliesSince: async (since: string, includeSynthetic = false): Promise<WatcherReplyRow[]> =>
        (
          await db.all(
            `SELECT r.reply_id, r.touch_id, t.opportunity_id, t.version, t.inbox_id, r.class, r.received_at
               FROM replies r LEFT JOIN touches t ON t.touch_id = r.touch_id
              WHERE r.received_at >= ? AND ${syn(includeSynthetic, "r.synthetic")}
              ORDER BY r.received_at, r.reply_id LIMIT 20000`,
            [since],
          )
        ).map((r) => ({
          reply_id: r.reply_id as string,
          touch_id: (r.touch_id as string | null) ?? null,
          opportunity_id: (r.opportunity_id as string | null) ?? null,
          version: r.version === null || r.version === undefined ? null : Number(r.version),
          inbox_id: (r.inbox_id as string | null) ?? null,
          class: r.class as string,
          received_at: r.received_at as string,
        })),
      /** Live, real spend per hour since `since` (UTC hours, "YYYY-MM-DDTHH"). */
      spendByHour: async (
        since: string,
        includeSynthetic = false,
      ): Promise<{ hour: string; gbp: number; rows: number }[]> =>
        (
          await db.all(
            `SELECT substr(at, 1, 13) AS hour, SUM(amount_gbp) AS gbp, COUNT(*) AS n FROM cost_events
              WHERE at >= ? AND mode = 'live' AND (dry_run = 0 OR ${includeSynthetic ? 1 : 0} = 1)
                AND ${syn(includeSynthetic)}
              GROUP BY hour ORDER BY hour`,
            [since],
          )
        ).map((r) => ({ hour: r.hour as string, gbp: Number(r.gbp), rows: Number(r.n) })),
      /** Tickets blocked since before `before` (their last change). */
      blockedSince: async (
        before: string,
        includeSynthetic = false,
      ): Promise<{ ticket_id: string; title: string; updated_at: string }[]> =>
        (
          await db.all(
            `SELECT ticket_id, title, updated_at FROM tickets
              WHERE status = 'blocked' AND updated_at < ? AND ${syn(includeSynthetic)}
              ORDER BY updated_at LIMIT 200`,
            [before],
          )
        ).map((r) => ({
          ticket_id: r.ticket_id as string,
          title: r.title as string,
          updated_at: r.updated_at as string,
        })),
    },
  };
}

export type WatcherReadStorage = ReturnType<typeof watcherReadStorage>;
