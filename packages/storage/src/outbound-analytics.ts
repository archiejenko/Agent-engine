import type { SqlDriver, SqlValue } from "./driver.ts";

/**
 * Core build Phase 4 (core database, migration 0052): the reads behind the analytics panels, and the
 * manual revenue table. Only reads and one append: every sum and rate is computed in infra/nodes code
 * from these rows (CLAUDE.md rule 4), and every figure there names the rows it came from.
 *
 * All queries stay inside the core database (placement rule): cost_events, touches, replies,
 * revenue_events, opportunity_sales and manual_revenue all live there. Which businesses came from which
 * ICP is a facts-database read (business_origins), done separately and joined in code.
 */

export type SpendDimension = "agent" | "provider" | "ticket_id";

export interface SpendGroup {
  key: string | null;
  gbp: number;
  events: number;
  /** The first and last cost event in the group, for the trace. */
  first_event_id: string | null;
  last_event_id: string | null;
}

export interface BusinessEmailActivity {
  business_id: string;
  /** Sent at least once (dry run included: `sent_real` says whether any send was real). */
  sent: boolean;
  sent_real: boolean;
  bounced: boolean;
  replied: boolean;
  positive: boolean;
  touch_ids: string[];
  reply_ids: string[];
}

export interface EmailEventRow {
  touch_id: string;
  opportunity_id: string;
  business_id: string;
  origin: string | null;
  market: string;
  kind: "sent" | "bounced" | "replied" | "opted_out" | "complained" | "auto_reply";
  at: string;
  dry_run: boolean;
  synthetic: boolean;
}

export interface ManualRevenueRow {
  entry_id: string;
  received_on: string;
  amount_gbp: number;
  market: "UK" | "US";
  opportunity_id: string | null;
  ticket_id: string | null;
  business_id: string | null;
  note: string;
  reverses: string | null;
  entered_by: string;
  entered_at: string;
}

const CHUNK = 90; // D1 allows at most 100 bound parameters per statement.
const chunks = <T>(xs: T[]): T[][] => {
  const out: T[][] = [];
  for (let i = 0; i < xs.length; i += CHUNK) out.push(xs.slice(i, i + CHUNK));
  return out;
};
const DIMENSIONS: readonly SpendDimension[] = ["agent", "provider", "ticket_id"];

export function outboundAnalyticsStorage(db: SqlDriver) {
  return {
    outboundAnalytics: {
      /**
       * Spend grouped by agent, provider or ticket between `since` (inclusive) and `until` (exclusive).
       * Counts what the caps count: mode "live", not dry run. Synthetic rows are left out unless asked
       * for (real-money view). Rows with no value for the dimension come back with key null.
       */
      spendBy: async (o: {
        by: SpendDimension;
        since: string;
        until?: string;
        includeSynthetic?: boolean;
      }): Promise<SpendGroup[]> => {
        if (!DIMENSIONS.includes(o.by)) throw new Error(`unknown spend dimension ${o.by}`);
        const where = ["mode = 'live'", "dry_run = 0", "at >= ?"];
        const args: SqlValue[] = [o.since];
        if (o.until) {
          where.push("at < ?");
          args.push(o.until);
        }
        if (!o.includeSynthetic) where.push("synthetic = 0");
        return (
          await db.all<{
            k: string | null;
            gbp: number;
            n: number;
            first_id: string | null;
            last_id: string | null;
          }>(
            `SELECT ${o.by} AS k, COALESCE(SUM(amount_gbp), 0) AS gbp, COUNT(*) AS n,
                    MIN(event_id) AS first_id, MAX(event_id) AS last_id
               FROM cost_events WHERE ${where.join(" AND ")}
              GROUP BY ${o.by} ORDER BY gbp DESC, k`,
            args,
          )
        ).map((r) => ({
          key: r.k ?? null,
          gbp: Number(r.gbp),
          events: Number(r.n),
          first_event_id: r.first_id ?? null,
          last_event_id: r.last_id ?? null,
        }));
      },

      /**
       * UI Phase 3 (Money): spend per UTC day since `since`, live money (mode "live", not dry run)
       * apart from simulated spend (dry runs and non-live modes). Synthetic rows are left out unless
       * asked for. Days with no spend are absent (the caller fills them in).
       */
      dailySpend: async (o: {
        since: string;
        includeSynthetic?: boolean;
      }): Promise<{ day: string; live_gbp: number; simulated_gbp: number }[]> =>
        (
          await db.all<{ d: string; live: number; sim: number }>(
            `SELECT substr(at, 1, 10) AS d,
                    COALESCE(SUM(CASE WHEN mode = 'live' AND dry_run = 0 THEN amount_gbp END), 0) AS live,
                    COALESCE(SUM(CASE WHEN mode = 'live' AND dry_run = 0 THEN 0 ELSE amount_gbp END), 0) AS sim
               FROM cost_events WHERE at >= ? ${o.includeSynthetic ? "" : "AND synthetic = 0"}
              GROUP BY substr(at, 1, 10) ORDER BY d`,
            [o.since],
          )
        ).map((r) => ({ day: r.d, live_gbp: Number(r.live), simulated_gbp: Number(r.sim) })),

      /** The cost events behind one group (the trace a test re-adds). */
      spendRows: async (o: {
        by: SpendDimension;
        key: string | null;
        since: string;
        until?: string;
        includeSynthetic?: boolean;
      }): Promise<{ event_id: string; amount_gbp: number }[]> => {
        if (!DIMENSIONS.includes(o.by)) throw new Error(`unknown spend dimension ${o.by}`);
        const where = ["mode = 'live'", "dry_run = 0", "at >= ?"];
        const args: SqlValue[] = [o.since];
        if (o.until) {
          where.push("at < ?");
          args.push(o.until);
        }
        if (!o.includeSynthetic) where.push("synthetic = 0");
        if (o.key === null) where.push(`${o.by} IS NULL`);
        else {
          where.push(`${o.by} = ?`);
          args.push(o.key);
        }
        return (
          await db.all<{ event_id: string; amount_gbp: number }>(
            `SELECT event_id, amount_gbp FROM cost_events WHERE ${where.join(" AND ")} ORDER BY event_id`,
            args,
          )
        ).map((r) => ({ event_id: r.event_id, amount_gbp: Number(r.amount_gbp) }));
      },

      /**
       * What happened to these businesses' emails (holdout left out, rule 22). A bounce is a reply row of
       * class "bounce"; auto-replies and bounces are not replies; "positive" is a reply classed positive.
       */
      activityForBusinesses: async (
        ids: string[],
        o: { includeSynthetic?: boolean } = {},
      ): Promise<BusinessEmailActivity[]> => {
        const syn = o.includeSynthetic ? "" : " AND t.synthetic = 0";
        const by = new Map<string, BusinessEmailActivity>();
        const get = (id: string) => {
          let a = by.get(id);
          if (!a) {
            a = {
              business_id: id,
              sent: false,
              sent_real: false,
              bounced: false,
              replied: false,
              positive: false,
              touch_ids: [],
              reply_ids: [],
            };
            by.set(id, a);
          }
          return a;
        };
        for (const part of chunks([...new Set(ids)])) {
          const marks = part.map(() => "?").join(", ");
          for (const t of await db.all<{ business_id: string; touch_id: string; dry_run: number }>(
            `SELECT t.business_id, t.touch_id, t.dry_run FROM touches t
              WHERE t.business_id IN (${marks}) AND t.sent_at IS NOT NULL AND t.holdout = 0${syn}
              ORDER BY t.touch_id`,
            part,
          )) {
            const a = get(t.business_id);
            a.sent = true;
            if (Number(t.dry_run) === 0) a.sent_real = true;
            a.touch_ids.push(t.touch_id);
          }
          for (const r of await db.all<{ business_id: string; reply_id: string; class: string }>(
            `SELECT t.business_id, r.reply_id, r.class FROM replies r JOIN touches t ON t.touch_id = r.touch_id
              WHERE t.business_id IN (${marks}) AND t.holdout = 0${syn}${o.includeSynthetic ? "" : " AND r.synthetic = 0"}
              ORDER BY r.reply_id`,
            part,
          )) {
            const a = get(r.business_id);
            a.reply_ids.push(r.reply_id);
            if (r.class === "bounce") a.bounced = true;
            else if (r.class !== "auto_reply") a.replied = true;
            if (r.class === "positive") a.positive = true;
          }
        }
        return [...by.values()].sort((x, y) => x.business_id.localeCompare(y.business_id));
      },

      /** The email_events view for one campaign (opportunity), oldest first. Holdout left out. */
      emailEvents: async (
        opportunityId: string,
        o: { includeSynthetic?: boolean; limit?: number } = {},
      ): Promise<EmailEventRow[]> =>
        (
          await db.all<Record<string, unknown>>(
            `SELECT * FROM email_events WHERE opportunity_id = ? AND holdout = 0${o.includeSynthetic ? "" : " AND synthetic = 0"}
              ORDER BY at, touch_id, kind LIMIT ?`,
            [opportunityId, o.limit ?? 500],
          )
        ).map((r) => ({
          touch_id: String(r.touch_id),
          opportunity_id: String(r.opportunity_id),
          business_id: String(r.business_id),
          origin: (r.origin as string | null) ?? null,
          market: String(r.market),
          kind: r.kind as EmailEventRow["kind"],
          at: String(r.at),
          dry_run: Number(r.dry_run) === 1,
          synthetic: Number(r.synthetic) === 1,
        })),

      /** Real (not test-mode, not synthetic) payments since a date: Stripe and x402. */
      realRevenueSince: async (
        since: string,
      ): Promise<{ event_id: string; rail: string; amount_gbp: number; settled_at: string }[]> =>
        (
          await db.all<{ event_id: string; rail: string; amount_gbp: number; settled_at: string }>(
            `SELECT event_id, rail, amount_gbp, settled_at FROM revenue_events
              WHERE test_mode = 0 AND settled_at >= ? ORDER BY settled_at, event_id`,
            [since],
          )
        ).map((r) => ({ ...r, amount_gbp: Number(r.amount_gbp) })),
    },

    /**
     * Revenue Archie types in. Append-only; never read by any learning, scoring or autonomy code (rule
     * 12; tests/architecture.test.ts checks who may read it).
     */
    manualRevenue: {
      add: async (r: ManualRevenueRow): Promise<boolean> =>
        (
          await db.run(
            `INSERT OR IGNORE INTO manual_revenue (entry_id, received_on, amount_gbp, market, opportunity_id,
               ticket_id, business_id, note, reverses, entered_by, entered_at)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
            [
              r.entry_id,
              r.received_on,
              r.amount_gbp,
              r.market,
              r.opportunity_id,
              r.ticket_id,
              r.business_id,
              r.note,
              r.reverses,
              r.entered_by,
              r.entered_at,
            ],
          )
        ).changes === 1,
      get: async (id: string): Promise<ManualRevenueRow | null> => {
        const [r] = await db.all<ManualRevenueRow>(
          "SELECT * FROM manual_revenue WHERE entry_id = ?",
          [id],
        );
        return r ? { ...r, amount_gbp: Number(r.amount_gbp) } : null;
      },
      /** Entries received on or after `since` (YYYY-MM-DD), newest first. */
      list: async (o: { since?: string; limit?: number } = {}): Promise<ManualRevenueRow[]> =>
        (
          await db.all<ManualRevenueRow>(
            `SELECT * FROM manual_revenue WHERE received_on >= ?
              ORDER BY received_on DESC, entered_at DESC LIMIT ?`,
            [o.since ?? "0000-00-00", o.limit ?? 500],
          )
        ).map((r) => ({ ...r, amount_gbp: Number(r.amount_gbp) })),
      /** Whether an entry has already been reversed (an entry can be reversed once). */
      reversalOf: async (id: string): Promise<string | null> => {
        const [r] = await db.all<{ entry_id: string }>(
          "SELECT entry_id FROM manual_revenue WHERE reverses = ?",
          [id],
        );
        return r?.entry_id ?? null;
      },
    },
  };
}

export type OutboundAnalyticsStorage = ReturnType<typeof outboundAnalyticsStorage>;
