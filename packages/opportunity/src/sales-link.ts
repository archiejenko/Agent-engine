import { loadSalesLinkConfig, type SalesLinkConfig } from "@ae/config";
import type { OpportunityConfig } from "@ae/contracts";
import type { OfferLinkRow, SaleEvent, SaleMethod, SaleRow, Storage, TouchRow } from "@ae/storage";

/**
 * Archie's hard precondition (Phase 4 approval, item 3): **no opportunity may enter `distribute`, or
 * any stage after it, until its sales are linked to it**, so `paid`, `revenue_gbp` and `margin_per_gbp`
 * measure this opportunity's own money.
 *
 * Built here (2026-12-04):
 * - **`recordPayment` / `recordSale`** are the only way a payment is written. Every payment (Stripe
 *   checkout, renewal, products checkout, x402 call) goes into the payments ledger AND the sales ledger
 *   (`opportunity_sales`), attributed to an opportunity, version and touch, or kept as unlinked. An
 *   architecture test refuses any other caller of `storage.ledger.record`.
 * - **Attribution** is deterministic (no model), in this order:
 *   1. `offer_link`: the checkout carried the touch (an offer link Archie made for it);
 *   2. `touch_task`: the paying task is an opportunity touch;
 *   3. `business_window`: the business's most recent sent touch within `attribution_window_days` before
 *      the payment. A live payment links only to a real (not dry-run, not synthetic) touch; a Stripe
 *      test-mode payment may link to a dry-run touch;
 *   4. otherwise `unlinked` (kept, and an alert says so).
 *   Refunds and cancellations follow the payment they undo (`follows_sale`). x402 payments link only
 *   through an endpoint listed in `sales-link.json` (`endpoint`).
 * - **`salesLinkage`** answers "linked" only when the opportunity's route has a sales path in
 *   `sales-link.json` whose rails all record through here, AND a Stripe test-mode payment for this
 *   opportunity version has come through that path end to end (the wire test). The lifecycle's write path
 *   (`applyTransition`) calls it itself and never trusts a caller.
 */
export interface SalesLink {
  linked: boolean;
  why: string;
}

export const SALES_UNLINKED =
  "sales aren't linked to this opportunity yet (no test payment has come through its checkout: the wire test)";

/** Stages that need linked sales: distribute and everything after it. */
export const NEEDS_SALES_LINK = ["distribute", "serve", "scale"] as const;

/** Rails whose every payment entry point records through `recordPayment`/`recordSale` (tested). */
export const WIRED_RAILS = ["stripe", "x402"] as const;

const DAY = 86_400_000;

/** `gb-ch:<number>` for a Companies House number; other ids pass through. */
export const businessIdFor = (entityId: string) =>
  entityId.includes(":") ? entityId : `gb-ch:${entityId}`;

export interface SaleInput {
  rail: "stripe" | "x402";
  /** The payment's own id (Checkout Session, invoice, charge, subscription, transaction). */
  reference: string;
  event: SaleEvent;
  /** Positive £; a refund is stored negative, a cancellation as 0. */
  amount_gbp: number;
  /** Companies House number (or a business id) of the buyer's business, if known. */
  entity_id: string | null;
  /** The outreach task that earned it, if known. */
  source_task_id?: string | null;
  /** The touch the checkout carried (an offer link's), if any. */
  touch_id?: string | null;
  /** For a refund or cancellation: the payment it undoes. */
  follows?: { rail: "stripe" | "x402"; reference: string } | null;
  /** For x402: the endpoint that was paid for. */
  endpoint?: string | null;
  test_mode: boolean;
  synthetic: boolean;
  at: string;
}

type Attribution = Pick<
  SaleRow,
  "opportunity_id" | "version" | "touch_id" | "price_arm" | "method" | "why"
>;

const fromTouch = (t: TouchRow, method: SaleMethod, why: string): Attribution => ({
  opportunity_id: t.opportunity_id,
  version: t.version,
  touch_id: t.touch_id,
  price_arm: t.price_arm,
  method,
  why,
});
const UNLINKED = (why: string): Attribution => ({
  opportunity_id: null,
  version: null,
  touch_id: null,
  price_arm: null,
  method: "unlinked",
  why,
});

/** Which opportunity (and touch) a payment belongs to. Deterministic: same rows in, same answer. */
export async function attributeSale(
  storage: Storage,
  i: SaleInput,
  cfg: SalesLinkConfig = loadSalesLinkConfig(),
): Promise<Attribution> {
  if (i.follows) {
    const first = await storage.sales.get(i.follows.rail, i.follows.reference, "paid");
    if (first)
      return first.opportunity_id === null
        ? UNLINKED(`follows unlinked payment ${i.follows.reference}`)
        : {
            opportunity_id: first.opportunity_id,
            version: first.version,
            touch_id: first.touch_id,
            price_arm: first.price_arm,
            method: "follows_sale",
            why: `follows payment ${i.follows.reference}`,
          };
  }
  if (i.rail === "x402") {
    const e = i.endpoint ? cfg.x402_endpoints[i.endpoint] : undefined;
    return e
      ? {
          opportunity_id: e.opportunity_id,
          version: e.version,
          touch_id: null,
          price_arm: null,
          method: "endpoint",
          why: `x402 endpoint ${i.endpoint} sells for this opportunity`,
        }
      : UNLINKED(`no opportunity sells x402 endpoint ${i.endpoint ?? "(unknown)"}`);
  }
  if (i.touch_id) {
    const t = await storage.touches.get(i.touch_id);
    if (t) return fromTouch(t, "offer_link", `the checkout carried touch ${t.touch_id}`);
  }
  if (i.source_task_id) {
    const task = await storage.tasks.get(i.source_task_id);
    const tid = (task?.state as { opportunity_touch?: { touch_id?: string } } | undefined)
      ?.opportunity_touch?.touch_id;
    const t = tid ? await storage.touches.get(tid) : null;
    if (t) return fromTouch(t, "touch_task", `the paying task ${i.source_task_id} is touch ${tid}`);
  }
  if (i.entity_id) {
    const business = businessIdFor(i.entity_id);
    const at = Date.parse(i.at);
    const from = at - cfg.attribution_window_days * DAY;
    const t = (await storage.touchesForBusiness(business)).find(
      (x) =>
        x.status === "sent" &&
        x.sent_at !== null &&
        Date.parse(x.sent_at) <= at &&
        Date.parse(x.sent_at) >= from &&
        (i.synthetic || !x.synthetic) &&
        (i.test_mode || !x.dry_run),
    );
    if (t)
      return fromTouch(
        t,
        "business_window",
        `${business}'s most recent touch within ${cfg.attribution_window_days} days`,
      );
    return UNLINKED(
      `no touch to ${business} in the ${cfg.attribution_window_days} days before this payment`,
    );
  }
  return UNLINKED("the payment names no business, task or touch");
}

/**
 * Writes one sale to the sales ledger, attributed. Once per (rail, reference, event): a replay is a
 * no-op and returns the row already there. An unlinked Stripe sale raises an alert.
 */
export async function recordSale(
  storage: Storage,
  i: SaleInput,
  cfg: SalesLinkConfig = loadSalesLinkConfig(),
): Promise<{ first: boolean; sale: SaleRow }> {
  const existing = await storage.sales.get(i.rail, i.reference, i.event);
  if (existing) return { first: false, sale: existing };
  const a = await attributeSale(storage, i, cfg);
  const amount =
    i.event === "refunded" ? -Math.abs(i.amount_gbp) : i.event === "churned" ? 0 : i.amount_gbp;
  const row = {
    rail: i.rail,
    reference: i.reference,
    event: i.event,
    amount_gbp: Math.round(amount * 100) / 100,
    // A refund or cancellation belongs to the business of the payment it undoes.
    business_id:
      (i.follows
        ? (await storage.sales.get(i.follows.rail, i.follows.reference, "paid"))?.business_id
        : null) ?? (i.entity_id ? businessIdFor(i.entity_id) : null),
    ...a,
    test_mode: i.test_mode,
    synthetic: i.synthetic,
    at: i.at,
  };
  const first = await storage.sales.add(row);
  // Alert only when the payment named something to link by (a business, task or touch) and still
  // didn't link: a products checkout or an x402 call names no buyer business, and isn't an error.
  const named = !!(i.entity_id || i.source_task_id || i.touch_id || i.follows);
  if (first && a.method === "unlinked" && i.rail === "stripe" && named)
    await storage.alerts.raise(
      "sales",
      `A ${i.event} (£${Math.abs(row.amount_gbp).toFixed(2)}) isn't linked to any opportunity: ${a.why}`,
      { rail: i.rail, reference: i.reference },
    );
  return { first, sale: (await storage.sales.get(i.rail, i.reference, i.event)) as SaleRow };
}

/**
 * The one way a payment is written: the payments ledger row (as before) and its sale. Returns whether
 * the payment is new (a replayed webhook returns false and changes nothing).
 */
export async function recordPayment(
  storage: Storage,
  p: {
    rail: "stripe" | "x402";
    reference: string;
    payer: string | null;
    amount_gbp: number;
    currency_amount: string;
    dry_run: boolean;
    task_id: string | null;
  },
  sale: Omit<SaleInput, "rail" | "reference" | "event" | "amount_gbp" | "test_mode"> & {
    test_mode?: boolean;
  },
  cfg: SalesLinkConfig = loadSalesLinkConfig(),
): Promise<boolean> {
  const first = await storage.ledger.record(p);
  await recordSale(
    storage,
    {
      ...sale,
      rail: p.rail,
      reference: p.reference,
      event: "paid",
      amount_gbp: p.amount_gbp,
      source_task_id: sale.source_task_id ?? p.task_id,
      test_mode: sale.test_mode ?? p.dry_run,
    },
    cfg,
  );
  return first;
}

// ---- Linkage: the precondition for distribute

export async function salesLinkage(
  storage: Storage,
  opportunity_id: string,
  version: number,
  cfg: SalesLinkConfig = loadSalesLinkConfig(),
): Promise<SalesLink> {
  const row = await storage.portfolio.opportunities.get(opportunity_id, version);
  if (!row) return { linked: false, why: `no opportunity ${opportunity_id} v${version}` };
  const c = row.config as OpportunityConfig | null;
  const routeId = c?.route?.route_id ?? row.route_id;
  const route = cfg.routes[routeId];
  if (!route)
    return { linked: false, why: `route ${routeId} has no sales path in sales-link.json` };
  const unwired = route.rails.filter((r) => !(WIRED_RAILS as readonly string[]).includes(r));
  if (unwired.length)
    return { linked: false, why: `payments on ${unwired.join(", ")} aren't recorded as sales` };
  const sales = await storage.sales.forOpportunity(opportunity_id, version);
  const wireTest = sales.find(
    (s) =>
      s.event === "paid" &&
      s.test_mode &&
      !s.synthetic &&
      (route.checkout === "offer_link" ? s.method === "offer_link" : s.method === "endpoint"),
  );
  if (!wireTest)
    return {
      linked: false,
      why: `no test payment has come through this opportunity's ${route.checkout === "offer_link" ? "offer link" : "x402 endpoint"} yet (the wire test: docs/runbooks/sales-link.md)`,
    };
  return {
    linked: true,
    why: `sales record this opportunity (wire test ${wireTest.reference} linked by ${wireTest.method})`,
  };
}

// ---- Offer links: a checkout for one touch, at its opportunity's price for the touch's arm

/** The price an offer link charges, from the opportunity's signed config, or why it can't. */
export function offerPrice(
  c: OpportunityConfig,
  priceArm: string | null,
): { setup_gbp: number; monthly_gbp: number } | { refused: string } {
  const setup = (c.route.offer as { setup_gbp?: number | null } | undefined)?.setup_gbp;
  if (setup === null || setup === undefined)
    return { refused: "the setup fee isn't set in the opportunity's config" };
  const arm = c.arms.price.find((p) => p.arm === priceArm) ?? null;
  if (!arm) return { refused: `the touch has no price arm (${priceArm ?? "none"})` };
  if (arm.monthly_gbp === null || arm.monthly_gbp === undefined)
    return { refused: `price arm ${arm.arm}'s monthly price isn't set` };
  if (arm.assumed) return { refused: `price arm ${arm.arm}'s price is still assumed` };
  return { setup_gbp: setup, monthly_gbp: arm.monthly_gbp };
}

/** A checkout link's token: 32 random bytes (256 bits), base64url, 43 characters. Unguessable. */
export const OFFER_TOKEN = /^[A-Za-z0-9_-]{43}$/;
export function newOfferToken(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(32));
  let bin = "";
  for (const x of bytes) bin += String.fromCharCode(x);
  return btoa(bin).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

/**
 * Whether a checkout link could be made for this touch now, and at what price. Makes nothing: the
 * interested-reply card uses it to show the price, and the link is made only on Archie's approval.
 */
export async function offerLinkPreview(
  storage: Storage,
  touchId: string,
  cfg: SalesLinkConfig = loadSalesLinkConfig(),
): Promise<
  | { touch: TouchRow; offer_arm: string | null; setup_gbp: number; monthly_gbp: number }
  | { refused: string }
> {
  const t = await storage.touches.get(touchId);
  if (!t) return { refused: `no touch ${touchId}` };
  if (t.status !== "sent") return { refused: `touch ${touchId} wasn't sent (${t.status})` };
  const row = await storage.portfolio.opportunities.get(t.opportunity_id, t.version);
  if (!row?.config) return { refused: `no opportunity ${t.opportunity_id} v${t.version}` };
  const c = row.config as OpportunityConfig;
  if (cfg.routes[c.route.route_id]?.checkout !== "offer_link")
    return { refused: `route ${c.route.route_id} doesn't sell through offer links` };
  const price = offerPrice(c, t.price_arm);
  if ("refused" in price) return price;
  return { touch: t, offer_arm: c.arms.offer[0] ?? null, ...price };
}

/**
 * Makes the checkout link for one sent touch. Making it revokes the business's earlier unused links,
 * so a business has at most one live link (Archie, 2026-12-04); each link can be used once.
 */
export async function createOfferLink(
  storage: Storage,
  o: { touch_id: string; created_by: string; now: Date },
  cfg: SalesLinkConfig = loadSalesLinkConfig(),
): Promise<OfferLinkRow | { refused: string }> {
  const t = await storage.touches.get(o.touch_id);
  if (!t) return { refused: `no touch ${o.touch_id}` };
  if (t.status !== "sent") return { refused: `touch ${o.touch_id} wasn't sent (${t.status})` };
  const row = await storage.portfolio.opportunities.get(t.opportunity_id, t.version);
  if (!row?.config) return { refused: `no opportunity ${t.opportunity_id} v${t.version}` };
  const c = row.config as OpportunityConfig;
  const route = cfg.routes[c.route.route_id];
  if (route?.checkout !== "offer_link")
    return { refused: `route ${c.route.route_id} doesn't sell through offer links` };
  const price = offerPrice(c, t.price_arm);
  if ("refused" in price) return price;
  const link: OfferLinkRow = {
    token: newOfferToken(),
    touch_id: t.touch_id,
    opportunity_id: t.opportunity_id,
    version: t.version,
    business_id: t.business_id,
    price_arm: t.price_arm,
    setup_gbp: price.setup_gbp,
    monthly_gbp: price.monthly_gbp,
    synthetic: t.synthetic,
    created_by: o.created_by,
    created_at: o.now.toISOString(),
    expires_at: new Date(o.now.getTime() + cfg.offer_link_ttl_days * DAY).toISOString(),
  };
  await storage.offerLinks.add(link);
  await storage.offerLinks.revokeForBusiness(link.business_id, link.created_at, link.token);
  return link;
}

// ---- Money for the lifecycle

/**
 * This opportunity's own money from the sales ledger. Test-mode payments never count. A sale counts
 * when its touch is one the metrics count (so synthetic, holdout and dry-run touches stay out, unless
 * `includeSynthetic`), or when it has no touch (an x402 endpoint sale). `paid` is the number of distinct
 * businesses whose payments, net of refunds, are above zero.
 */
export async function linkedMoney(
  storage: Storage,
  o: { opportunity_id: string; countedTouchIds: Set<string>; includeSynthetic?: boolean },
): Promise<{ paid: number; revenue_gbp: number }> {
  const sales = (await storage.sales.forOpportunity(o.opportunity_id)).filter(
    (s) =>
      !s.test_mode &&
      (o.includeSynthetic || !s.synthetic) &&
      (s.touch_id === null || o.countedTouchIds.has(s.touch_id)),
  );
  const byBusiness = new Map<string, number>();
  let revenue = 0;
  for (const s of sales) {
    revenue += s.amount_gbp;
    const k = s.business_id ?? s.reference;
    byBusiness.set(k, (byBusiness.get(k) ?? 0) + s.amount_gbp);
  }
  return {
    paid: [...byBusiness.values()].filter((v) => v > 0.005).length,
    revenue_gbp: Math.round(revenue * 100) / 100,
  };
}
