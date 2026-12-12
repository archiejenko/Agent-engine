import { loadOffersConfig, loadSendRulesConfig, type SendRulesConfig } from "@ae/config";
import type { OffersConfig } from "@ae/contracts";
import { canonicalBusinessId } from "@ae/guardrails";
import type { Storage } from "@ae/storage";

/**
 * Outbound Phase 6 (PLAN-outbound.md §9, step 3): customers.
 *
 * - The account view: lifetime value from the sales ledger (real, live-mode payments less refunds) and the
 *   offers bought (through the touch each sale is linked to).
 * - Cross-sell: a paying customer may be offered the next fulfilment-ready offer they haven't bought, at
 *   most ONCE per `cross_sell_window_days` (60), on the `existing_customer` basis. Day 59 is refused, day
 *   60 allowed. The log is written only when a cross-sell is actually approached.
 * Deterministic, no model.
 */

const DAY = 86_400_000;

/** Whether a cross-sell is allowed `now`, given the last one (pure). Whole days, rounded down. */
export function crossSellAllowed(
  lastAt: string | null,
  now: Date,
  windowDays: number,
): { allowed: boolean; days_since: number | null; next_at: string | null } {
  if (!lastAt) return { allowed: true, days_since: null, next_at: null };
  const since = Math.floor((now.getTime() - new Date(lastAt).getTime()) / DAY);
  const next = new Date(new Date(lastAt).getTime() + windowDays * DAY).toISOString();
  return since >= windowDays
    ? { allowed: true, days_since: since, next_at: null }
    : { allowed: false, days_since: since, next_at: next };
}

export interface CustomerAccount {
  business_id: string;
  customer: boolean;
  lifetime_value_gbp: number;
  payments: number;
  first_paid_at: string | null;
  last_paid_at: string | null;
  offers_bought: string[];
  cross_sell: {
    allowed: boolean;
    why: string;
    offer_id: string | null;
    last_at: string | null;
    next_at: string | null;
  };
}

export async function customerAccount(
  storage: Storage,
  businessId: string,
  o: { now: Date; cfg?: SendRulesConfig; offers?: OffersConfig; includeSynthetic?: boolean },
): Promise<CustomerAccount> {
  const id = canonicalBusinessId(businessId);
  const cfg = o.cfg ?? loadSendRulesConfig();
  const life = await storage.outboundAccounts.lifetime(id, {
    includeSynthetic: o.includeSynthetic ?? false,
  });
  const customer = life.payments > 0;
  const last = await storage.outboundAccounts.lastCrossSell(id);
  const window = crossSellAllowed(last?.at ?? null, o.now, cfg.customers.cross_sell_window_days);
  const next =
    (o.offers ?? loadOffersConfig()).offers.find(
      (x) => x.fulfilment_ready && !life.offers.includes(x.offer_id),
    )?.offer_id ?? null;
  const why = !customer
    ? "not a paying customer"
    : !window.allowed
      ? `one cross-sell per ${cfg.customers.cross_sell_window_days} days (last ${window.days_since} days ago)`
      : !next
        ? "no ready offer they haven't bought"
        : "allowed";
  return {
    business_id: id,
    customer,
    lifetime_value_gbp: life.paid_gbp,
    payments: life.payments,
    first_paid_at: life.first_paid_at,
    last_paid_at: life.last_paid_at,
    offers_bought: life.offers,
    cross_sell: {
      allowed: why === "allowed",
      why,
      offer_id: next,
      last_at: last?.at ?? null,
      next_at: window.next_at,
    },
  };
}

/**
 * Records a cross-sell approach. Refused (nothing written) unless the account allows it now, so the
 * 60-day rule holds wherever the approach starts.
 */
export async function recordCrossSell(
  storage: Storage,
  r: { business_id: string; offer_id: string; touch_id: string | null; synthetic: boolean },
  o: { now: Date; cfg?: SendRulesConfig; offers?: OffersConfig },
): Promise<{ recorded: boolean; why: string }> {
  const acc = await customerAccount(storage, r.business_id, {
    ...o,
    includeSynthetic: r.synthetic,
  });
  if (!acc.cross_sell.allowed) return { recorded: false, why: acc.cross_sell.why };
  if (acc.cross_sell.offer_id !== r.offer_id)
    return { recorded: false, why: `the next offer is ${acc.cross_sell.offer_id}` };
  await storage.outboundAccounts.addCrossSell({
    business_id: acc.business_id,
    offer_id: r.offer_id,
    touch_id: r.touch_id,
    touched_at: o.now.toISOString(),
    synthetic: r.synthetic,
  });
  return { recorded: true, why: "allowed" };
}
