import type { SqlDriver } from "./driver.ts";
import type { TouchRow } from "./v4p3.ts";

/**
 * v4 sales linked to opportunities (core database, migration 0037): the sales ledger (one row per money
 * event, attributed or not) and per-touch checkout links. Attribution itself is decided in code
 * (`@ae/opportunity` → `sales-link.ts`); this only stores and reads.
 */
export type SaleEvent = "paid" | "refunded" | "churned";
export type SaleMethod =
  | "offer_link"
  | "touch_task"
  | "business_window"
  | "follows_sale"
  | "endpoint"
  | "unlinked";

export interface SaleRow {
  sale_id: string;
  rail: "stripe" | "x402";
  reference: string;
  event: SaleEvent;
  amount_gbp: number;
  business_id: string | null;
  opportunity_id: string | null;
  version: number | null;
  touch_id: string | null;
  price_arm: string | null;
  method: SaleMethod;
  why: string;
  test_mode: boolean;
  synthetic: boolean;
  at: string;
  recorded_at: string;
}

export interface OfferLinkRow {
  token: string;
  touch_id: string;
  opportunity_id: string;
  version: number;
  business_id: string;
  price_arm: string | null;
  setup_gbp: number;
  monthly_gbp: number;
  synthetic: boolean;
  created_by: string;
  created_at: string;
  expires_at: string;
  /** Set once, when the buyer starts checkout: a link can be used once (Archie, 2026-12-04). */
  used_at?: string | null;
  /** Set when a newer link for the same business replaces it: one live link per business. */
  revoked_at?: string | null;
}

const b = (v: unknown) => Number(v) === 1;
const n = (v: unknown) => (v === null || v === undefined ? null : Number(v));

export function v4SalesStorage(db: SqlDriver) {
  const toSale = (r: Record<string, unknown>): SaleRow => ({
    sale_id: r.sale_id as string,
    rail: r.rail as SaleRow["rail"],
    reference: r.reference as string,
    event: r.event as SaleEvent,
    amount_gbp: Number(r.amount_gbp),
    business_id: (r.business_id as string | null) ?? null,
    opportunity_id: (r.opportunity_id as string | null) ?? null,
    version: n(r.version),
    touch_id: (r.touch_id as string | null) ?? null,
    price_arm: (r.price_arm as string | null) ?? null,
    method: r.method as SaleMethod,
    why: r.why as string,
    test_mode: b(r.test_mode),
    synthetic: b(r.synthetic),
    at: r.at as string,
    recorded_at: r.recorded_at as string,
  });
  const toLink = (r: Record<string, unknown>): OfferLinkRow => ({
    token: r.token as string,
    touch_id: r.touch_id as string,
    opportunity_id: r.opportunity_id as string,
    version: Number(r.version),
    business_id: r.business_id as string,
    price_arm: (r.price_arm as string | null) ?? null,
    setup_gbp: Number(r.setup_gbp),
    monthly_gbp: Number(r.monthly_gbp),
    synthetic: b(r.synthetic),
    created_by: r.created_by as string,
    created_at: r.created_at as string,
    expires_at: r.expires_at as string,
    used_at: (r.used_at as string | null) ?? null,
    revoked_at: (r.revoked_at as string | null) ?? null,
  });

  return {
    sales: {
      /** Insert once per (rail, reference, event): a replayed webhook changes nothing. */
      add: async (s: Omit<SaleRow, "sale_id" | "recorded_at">): Promise<boolean> => {
        const r = await db.run(
          `INSERT INTO opportunity_sales (sale_id, rail, reference, event, amount_gbp, business_id,
             opportunity_id, version, touch_id, price_arm, method, why, test_mode, synthetic, at, recorded_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT (rail, reference, event) DO NOTHING`,
          [
            crypto.randomUUID(),
            s.rail,
            s.reference,
            s.event,
            s.amount_gbp,
            s.business_id,
            s.opportunity_id,
            s.version,
            s.touch_id,
            s.price_arm,
            s.method,
            s.why,
            s.test_mode ? 1 : 0,
            s.synthetic ? 1 : 0,
            s.at,
            new Date().toISOString(),
          ],
        );
        return r.changes > 0;
      },
      get: async (rail: string, reference: string, event: SaleEvent) => {
        const rows = await db.all(
          "SELECT * FROM opportunity_sales WHERE rail = ? AND reference = ? AND event = ?",
          [rail, reference, event],
        );
        return rows[0] ? toSale(rows[0]) : null;
      },
      /**
       * Pounds already recorded as refunded against one charge (positive). Refund rows are keyed
       * `<charge>#<cumulative pence>`; a row keyed by the bare charge id (before 2026-12-05) counts too.
       */
      refundedForCharge: async (rail: string, chargeId: string): Promise<number> => {
        const prefix = `${chargeId}#`;
        const r = await db.all<{ total: number | null }>(
          `SELECT SUM(amount_gbp) AS total FROM opportunity_sales
           WHERE rail = ? AND event = 'refunded' AND (reference = ? OR substr(reference, 1, ?) = ?)`,
          [rail, chargeId, prefix.length, prefix],
        );
        return Math.round(Math.abs(Number(r[0]?.total ?? 0)) * 100) / 100;
      },
      forOpportunity: async (opportunityId: string, version?: number) =>
        (version === undefined
          ? await db.all(
              "SELECT * FROM opportunity_sales WHERE opportunity_id = ? ORDER BY at, recorded_at",
              [opportunityId],
            )
          : await db.all(
              "SELECT * FROM opportunity_sales WHERE opportunity_id = ? AND version = ? ORDER BY at, recorded_at",
              [opportunityId, version],
            )
        ).map(toSale),
      unlinked: async (limit = 50) =>
        (
          await db.all(
            "SELECT * FROM opportunity_sales WHERE opportunity_id IS NULL ORDER BY at DESC LIMIT ?",
            [limit],
          )
        ).map(toSale),
    },

    offerLinks: {
      add: async (l: OfferLinkRow) => {
        await db.run(
          `INSERT INTO offer_links (token, touch_id, opportunity_id, version, business_id, price_arm,
             setup_gbp, monthly_gbp, synthetic, created_by, created_at, expires_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          [
            l.token,
            l.touch_id,
            l.opportunity_id,
            l.version,
            l.business_id,
            l.price_arm,
            l.setup_gbp,
            l.monthly_gbp,
            l.synthetic ? 1 : 0,
            l.created_by,
            l.created_at,
            l.expires_at,
          ],
        );
      },
      get: async (token: string) => {
        const rows = await db.all("SELECT * FROM offer_links WHERE token = ?", [token]);
        return rows[0] ? toLink(rows[0]) : null;
      },
      /**
       * Uses a link once, atomically: true only for the one caller that flips used_at, and only while
       * the link is unexpired and not revoked. A second use (or a race) gets false.
       */
      consume: async (token: string, at: string): Promise<boolean> => {
        const r = await db.run(
          `UPDATE offer_links SET used_at = ?
           WHERE token = ? AND used_at IS NULL AND revoked_at IS NULL AND expires_at > ?`,
          [at, token, at],
        );
        return r.changes > 0;
      },
      /** Undoes a use only when starting checkout failed before any session existed. */
      release: async (token: string, at: string): Promise<void> => {
        await db.run("UPDATE offer_links SET used_at = NULL WHERE token = ? AND used_at = ?", [
          token,
          at,
        ]);
      },
      /** Revokes a business's unused links (all but `keep`): one live link per business. */
      revokeForBusiness: async (businessId: string, at: string, keep: string): Promise<number> => {
        const r = await db.run(
          `UPDATE offer_links SET revoked_at = ?
           WHERE business_id = ? AND token <> ? AND used_at IS NULL AND revoked_at IS NULL`,
          [at, businessId, keep],
        );
        return r.changes;
      },
      forTouch: async (touchId: string) =>
        (
          await db.all("SELECT * FROM offer_links WHERE touch_id = ? ORDER BY created_at", [
            touchId,
          ])
        ).map(toLink),
    },

    /** The touches made to one business (any opportunity), newest first by send time. */
    touchesForBusiness: async (businessId: string): Promise<TouchRow[]> => {
      const rows = await db.all(
        "SELECT * FROM touches WHERE business_id = ? ORDER BY COALESCE(sent_at, created_at) DESC, touch_id",
        [businessId],
      );
      return rows.map((r) => ({
        touch_id: r.touch_id as string,
        opportunity_id: r.opportunity_id as string,
        version: Number(r.version),
        node_run_id: (r.node_run_id as string | null) ?? null,
        business_id: r.business_id as string,
        contact_id: (r.contact_id as string | null) ?? null,
        channel_id: r.channel_id as string,
        inbox_id: (r.inbox_id as string | null) ?? null,
        market: r.market as TouchRow["market"],
        region: (r.region as string | null) ?? null,
        arm_id: (r.arm_id as string | null) ?? null,
        price_arm: (r.price_arm as string | null) ?? null,
        arm_policy: (r.arm_policy as TouchRow["arm_policy"]) ?? null,
        holdout: b(r.holdout),
        basis: r.basis as TouchRow["basis"],
        compliance_pack: r.compliance_pack as string,
        status: r.status as TouchRow["status"],
        effect_key: (r.effect_key as string | null) ?? null,
        dry_run: b(r.dry_run),
        synthetic: b(r.synthetic),
        sent_at: (r.sent_at as string | null) ?? null,
        created_at: r.created_at as string,
      }));
    },
  };
}

export type V4SalesStorage = ReturnType<typeof v4SalesStorage>;
