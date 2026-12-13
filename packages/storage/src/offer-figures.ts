import type { SqlDriver } from "./driver.ts";

/**
 * Archie's decision 1 (2026-12-13), core database: the real (not dry-run, not synthetic, not holdout)
 * evidence behind an offer's figures, read from the ledger tables only (rule 12): sends, replies, paid
 * sales and the money spent. Read-only.
 */
export interface OfferEvidence {
  first_send_at: string | null;
  sends: number;
  replies: number;
  positive_replies: number;
  paid: number;
  sale_ids: string[];
  /** Real spend tagged as acquisition on those campaigns, and as serve on the businesses that paid. */
  acquisition_gbp: number;
  serve_gbp: number;
  sample_touch_ids: string[];
}

export function offerFigureStorage(db: SqlDriver) {
  return {
    offerFigures: {
      evidence: async (offerId: string): Promise<OfferEvidence> => {
        const real = `t.offer_id = ? AND t.sent_at IS NOT NULL AND t.dry_run = 0 AND t.synthetic = 0
          AND t.holdout = 0`;
        const [s] = await db.all<{ n: number; first: string | null }>(
          `SELECT COUNT(*) AS n, MIN(t.sent_at) AS first FROM touches t WHERE ${real}`,
          [offerId],
        );
        const [r] = await db.all<{ n: number; pos: number }>(
          `SELECT COUNT(*) AS n, SUM(CASE WHEN r.class = 'positive' THEN 1 ELSE 0 END) AS pos
             FROM replies r JOIN touches t ON t.touch_id = r.touch_id
            WHERE ${real} AND r.synthetic = 0 AND r.class IN ('positive', 'question', 'not_now')`,
          [offerId],
        );
        const sales = await db.all<{ sale_id: string; business_id: string | null }>(
          `SELECT s.sale_id, s.business_id FROM opportunity_sales s JOIN touches t ON t.touch_id = s.touch_id
            WHERE ${real} AND s.event = 'paid' AND s.test_mode = 0 AND s.synthetic = 0
            ORDER BY s.sale_id`,
          [offerId],
        );
        const [acq] = await db.all<{ gbp: number | null }>(
          `SELECT SUM(c.amount_gbp) AS gbp FROM cost_events c
            WHERE c.cost_kind = 'acquisition' AND c.dry_run = 0 AND c.synthetic = 0
              AND c.opportunity_id IN (SELECT DISTINCT t.opportunity_id FROM touches t WHERE ${real})`,
          [offerId],
        );
        const payers = [
          ...new Set(sales.map((x) => x.business_id).filter((b): b is string => !!b)),
        ];
        const [srv] = payers.length
          ? await db.all<{ gbp: number | null }>(
              `SELECT SUM(amount_gbp) AS gbp FROM cost_events
                WHERE cost_kind = 'serve' AND dry_run = 0 AND synthetic = 0
                  AND business_id IN (${payers.map(() => "?").join(", ")})`,
              payers,
            )
          : [{ gbp: 0 }];
        const sample = await db.all<{ touch_id: string }>(
          `SELECT t.touch_id FROM touches t WHERE ${real} ORDER BY t.sent_at, t.touch_id LIMIT 20`,
          [offerId],
        );
        return {
          first_send_at: s?.first ?? null,
          sends: Number(s?.n ?? 0),
          replies: Number(r?.n ?? 0),
          positive_replies: Number(r?.pos ?? 0),
          paid: sales.length,
          sale_ids: sales.map((x) => x.sale_id),
          acquisition_gbp: Number(acq?.gbp ?? 0),
          serve_gbp: Number(srv?.gbp ?? 0),
          sample_touch_ids: sample.map((x) => x.touch_id),
        };
      },
    },
  };
}

export type OfferFigureStorage = ReturnType<typeof offerFigureStorage>;
