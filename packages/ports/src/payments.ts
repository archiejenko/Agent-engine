/**
 * Card payments port (Stripe Checkout). The webhook signature check is REAL code used by both the fake
 * and the real provider: Stripe-Signature "t=<unix>,v1=<hex HMAC-SHA256 of `${t}.${rawBody}`>",
 * 5-minute tolerance.
 *
 * Checked against Stripe's docs (docs.stripe.com, 2026-12-05) at API version `STRIPE_API_VERSION`: every
 * request pins it with the `Stripe-Version` header, and a webhook event at any other version is refused
 * (`StripeVersionError`), because event shapes change between major versions. The webhook endpoint in
 * Stripe's dashboard must be created at this version (docs/live-cutover.md, Stage 6b).
 */
export const STRIPE_API_VERSION = "2026-11-18.endive";

/** A webhook event at a different API version than the one this code was written against. */
export class StripeVersionError extends Error {
  constructor(readonly got: string | null) {
    super(
      `Stripe event at API version ${got ?? "(none)"}, expected ${STRIPE_API_VERSION}: set the webhook endpoint's API version in Stripe`,
    );
  }
}
export interface CheckoutRequest {
  product: "human_report" | "monitoring_monthly";
  amount_gbp: number;
  description: string;
  success_url: string;
  cancel_url: string;
  customer_email?: string;
  metadata: Record<string, string>;
}

export interface PaymentProvider {
  readonly name: string;
  createCheckout(r: CheckoutRequest): Promise<{ id: string; url: string }>;
  /** Setup fee now + a monthly subscription (v2 "claim this site"). */
  createSubscriptionCheckout?(r: SubscriptionCheckoutRequest): Promise<{ id: string; url: string }>;
  /**
   * Cancel a subscription now (`DELETE /v1/subscriptions/{id}`). The site comes down when Stripe's
   * `customer.subscription.deleted` arrives, never on this call's answer alone.
   */
  cancelSubscription?(subscriptionId: string): Promise<{ status: string }>;
  /**
   * Which subscription a payment belongs to. A refunded charge doesn't name its invoice, so a refund is
   * traced PaymentIntent → invoice payment → invoice → `parent.subscription_details`.
   */
  subscriptionForPayment?(paymentIntent: string): Promise<SubscriptionRef | null>;
}

export interface SubscriptionRef {
  subscription_id: string;
  /** The subscription's metadata (set at checkout through `subscription_data.metadata`). */
  metadata: Record<string, string>;
}

export interface SubscriptionCheckoutRequest {
  product: "claim_site";
  setup_fee_gbp: number;
  monthly_gbp: number;
  description: string;
  success_url: string;
  cancel_url: string;
  customer_email: string;
  metadata: Record<string, string>;
  /** Sent as Stripe's Idempotency-Key, so a retried create never makes a second session. */
  idempotency_key?: string;
}

/**
 * Provider-neutral subscription events. The claim flow only ever sees these, so the Stripe-specific
 * mapping (`toSubscriptionEvent`) is the one place to check against Stripe's docs.
 */
export type SubscriptionEvent = (
  | {
      kind: "checkout_completed";
      event_id: string;
      session_id: string;
      subscription_id: string | null;
      amount_gbp: number;
      customer_email: string | null;
      metadata: Record<string, string>;
    }
  | {
      kind: "invoice_paid";
      event_id: string;
      invoice_id: string;
      subscription_id: string;
      amount_gbp: number;
      /** The first invoice is paid in the checkout; only renewals add revenue here. */
      first_invoice: boolean;
      /** The subscription's metadata snapshot on the invoice. */
      metadata: Record<string, string>;
    }
  | { kind: "subscription_deleted"; event_id: string; subscription_id: string }
  /** `customer.subscription.updated` with status `unpaid`: Stripe's retries ended without payment. */
  | { kind: "subscription_unpaid"; event_id: string; subscription_id: string }
  | {
      kind: "charge_refunded";
      event_id: string;
      charge_id: string;
      /** Cumulative: everything refunded on this charge so far. */
      amount_refunded_gbp: number;
      /** Stripe's `refunded`: true only once the whole charge has been refunded. */
      fully_refunded: boolean;
      /** Filled by the webhook from `subscriptionForPayment` when the charge doesn't say. */
      subscription_id: string | null;
      payment_intent: string | null;
      metadata: Record<string, string>;
    }
) & {
  /** Stripe's own flag: false for every test-mode event. The only test-mode signal we trust. */
  livemode: boolean;
};

/** A provider without a subscription checkout. */
export class NotVerifiedError extends Error {}

export interface CheckoutCompleted {
  event_id: string;
  session_id: string;
  amount_gbp: number;
  customer_email: string | null;
  metadata: Record<string, string>;
}

async function hmacHex(secret: string, message: string): Promise<string> {
  const key = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const sig = new Uint8Array(
    await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(message)),
  );
  return [...sig].map((b) => b.toString(16).padStart(2, "0")).join("");
}

export async function signStripePayload(
  rawBody: string,
  secret: string,
  t = Math.floor(Date.now() / 1000),
): Promise<string> {
  return `t=${t},v1=${await hmacHex(secret, `${t}.${rawBody}`)}`;
}

export class WebhookSignatureError extends Error {}

/** Thrown when card payments are refused because delivery is switched off (kill switch, guardrail 7). */
export class PaymentsPausedError extends Error {}

/** Wraps a provider so no checkout is created while the product can't be delivered. */
export function guardedPayments(
  inner: PaymentProvider,
  allowed: (
    product: CheckoutRequest["product"] | SubscriptionCheckoutRequest["product"],
  ) => Promise<boolean>,
): PaymentProvider {
  return {
    name: inner.name,
    async createCheckout(r) {
      if (!(await allowed(r.product))) throw new PaymentsPausedError(r.product);
      return inner.createCheckout(r);
    },
    async createSubscriptionCheckout(r) {
      if (!(await allowed(r.product))) throw new PaymentsPausedError(r.product);
      if (!inner.createSubscriptionCheckout) throw new NotVerifiedError("no subscription checkout");
      return inner.createSubscriptionCheckout(r);
    },
    // A lookup, not a charge: allowed while delivery is paused, so refunds still reach their claim.
    // Cancelling stops charging, so it's allowed while payments are paused.
    ...(inner.cancelSubscription
      ? {
          cancelSubscription: async (id: string) =>
            (await inner.cancelSubscription?.(id)) ?? { status: "unknown" },
        }
      : {}),
    ...(inner.subscriptionForPayment
      ? {
          subscriptionForPayment: async (pi: string) =>
            (await inner.subscriptionForPayment?.(pi)) ?? null,
        }
      : {}),
  };
}

/** Checks a Stripe-Signature header (HMAC-SHA256 over `${t}.${body}`, 5-minute tolerance). */
export async function verifyStripeSignature(
  rawBody: string,
  header: string | null,
  secret: string,
  now = Date.now(),
  toleranceSec = 300,
): Promise<void> {
  if (!header || !secret) throw new WebhookSignatureError("missing signature or secret");
  const parts = Object.fromEntries(header.split(",").map((p) => p.split("=") as [string, string]));
  const t = Number(parts.t);
  const sigs = header
    .split(",")
    .filter((p) => p.startsWith("v1="))
    .map((p) => p.slice(3));
  if (!Number.isFinite(t) || sigs.length === 0)
    throw new WebhookSignatureError("malformed signature");
  if (Math.abs(now / 1000 - t) > toleranceSec) throw new WebhookSignatureError("signature too old");
  const expected = await hmacHex(secret, `${t}.${rawBody}`);
  const ok = sigs.some(
    (s) =>
      s.length === expected.length &&
      [...s].reduce((acc, c, i) => acc | (c.charCodeAt(0) ^ expected.charCodeAt(i)), 0) === 0,
  );
  if (!ok) throw new WebhookSignatureError("signature mismatch");
}

/**
 * Maps a (signature-checked) Stripe event to a SubscriptionEvent, or null for anything else. Field names
 * checked against Stripe's docs at `STRIPE_API_VERSION` (2026-12-05): Checkout Session (`mode`,
 * `payment_status`, `subscription`, `amount_total`, `currency`, `customer_email`, `customer_details.email`,
 * `metadata`), Invoice (`amount_paid`, `currency`, `billing_reason`, and the subscription under
 * `parent.subscription_details`; there is no top-level `subscription` at this version), Charge
 * (`amount_refunded`, `currency`, `payment_intent`; a charge doesn't name its invoice), Event (`livemode`,
 * `api_version`). An event at another API version throws `StripeVersionError`.
 */
export function toSubscriptionEvent(rawBody: string): SubscriptionEvent | null {
  const ev = JSON.parse(rawBody) as {
    id: string;
    type: string;
    livemode?: boolean;
    api_version?: string | null;
    data: { object: Record<string, unknown> };
  };
  if (ev.api_version !== STRIPE_API_VERSION) throw new StripeVersionError(ev.api_version ?? null);
  const livemode = ev.livemode === true;
  const o = ev.data?.object ?? {};
  const meta = (o.metadata as Record<string, string> | undefined) ?? {};
  const gbp = (pence: unknown) => (typeof pence === "number" ? pence / 100 : 0);
  switch (ev.type) {
    case "checkout.session.completed":
      if (o.mode !== "subscription" || o.currency !== "gbp" || o.payment_status !== "paid")
        return null;
      return {
        kind: "checkout_completed",
        event_id: ev.id,
        session_id: String(o.id),
        subscription_id: (o.subscription as string | null) ?? null,
        amount_gbp: gbp(o.amount_total),
        customer_email:
          (o.customer_email as string | null) ??
          (o.customer_details as { email?: string } | undefined)?.email ??
          null,
        metadata: meta,
        livemode,
      };
    case "invoice.paid": {
      const sd = (
        o.parent as {
          subscription_details?: {
            subscription?: string | { id: string };
            metadata?: Record<string, string> | null;
          } | null;
        } | null
      )?.subscription_details;
      const sub = typeof sd?.subscription === "string" ? sd.subscription : sd?.subscription?.id;
      if (o.currency !== "gbp" || !sub) return null;
      return {
        kind: "invoice_paid",
        event_id: ev.id,
        invoice_id: String(o.id),
        subscription_id: sub,
        amount_gbp: gbp(o.amount_paid),
        first_invoice: o.billing_reason === "subscription_create",
        metadata: sd?.metadata ?? {},
        livemode,
      };
    }
    case "customer.subscription.deleted":
      return {
        kind: "subscription_deleted",
        event_id: ev.id,
        subscription_id: String(o.id),
        livemode,
      };
    case "customer.subscription.updated":
      // Only one change matters here: the subscription went `unpaid` after Stripe's retries.
      if (o.status !== "unpaid") return null;
      return {
        kind: "subscription_unpaid",
        event_id: ev.id,
        subscription_id: String(o.id),
        livemode,
      };
    case "charge.refunded":
      if (o.currency !== "gbp") return null;
      return {
        kind: "charge_refunded",
        event_id: ev.id,
        charge_id: String(o.id),
        amount_refunded_gbp: gbp(o.amount_refunded),
        fully_refunded: o.refunded === true,
        subscription_id: (meta.subscription_id as string | undefined) ?? null,
        payment_intent:
          typeof o.payment_intent === "string"
            ? o.payment_intent
            : ((o.payment_intent as { id?: string } | null)?.id ?? null),
        metadata: meta,
        livemode,
      };
    default:
      return null;
  }
}

/** Verify and parse a Stripe webhook. Only checkout.session.completed (paid) is returned; others → null. */
export async function verifyStripeWebhook(
  rawBody: string,
  header: string | null,
  secret: string,
  now = Date.now(),
  toleranceSec = 300,
): Promise<CheckoutCompleted | null> {
  if (!header || !secret) throw new WebhookSignatureError("missing signature or secret");
  const parts = Object.fromEntries(header.split(",").map((p) => p.split("=") as [string, string]));
  const t = Number(parts.t);
  const sigs = header
    .split(",")
    .filter((p) => p.startsWith("v1="))
    .map((p) => p.slice(3));
  if (!Number.isFinite(t) || sigs.length === 0)
    throw new WebhookSignatureError("malformed signature");
  if (Math.abs(now / 1000 - t) > toleranceSec) throw new WebhookSignatureError("signature too old");
  const expected = await hmacHex(secret, `${t}.${rawBody}`);
  // Constant-time comparison.
  const ok = sigs.some(
    (s) =>
      s.length === expected.length &&
      [...s].reduce((acc, c, i) => acc | (c.charCodeAt(0) ^ expected.charCodeAt(i)), 0) === 0,
  );
  if (!ok) throw new WebhookSignatureError("signature mismatch");
  const event = JSON.parse(rawBody) as {
    id: string;
    type: string;
    data: {
      object: {
        id: string;
        amount_total: number;
        currency: string;
        customer_email?: string | null;
        customer_details?: { email?: string | null };
        metadata?: Record<string, string>;
        payment_status?: string;
      };
    };
  };
  if (event.type !== "checkout.session.completed") return null;
  const o = event.data.object;
  if (o.payment_status !== "paid" || o.currency !== "gbp") return null;
  return {
    event_id: event.id,
    session_id: o.id,
    amount_gbp: o.amount_total / 100,
    customer_email: o.customer_email ?? o.customer_details?.email ?? null,
    metadata: o.metadata ?? {},
  };
}

/** Fake Stripe: sessions in memory; `complete()` produces a correctly signed webhook. */
export class FakeStripe implements PaymentProvider {
  readonly name = "fake-stripe";
  sessions = new Map<string, CheckoutRequest>();
  subscriptionSessions = new Map<string, SubscriptionCheckoutRequest>();
  /** subscription → its metadata; payment intent → subscription (what Stripe's lookups would answer). */
  private subscriptions = new Map<string, Record<string, string>>();
  private paymentIntents = new Map<string, string>();
  private chargeIntents = new Map<string, string>();
  constructor(private readonly webhookSecret: string) {}

  async createSubscriptionCheckout(r: SubscriptionCheckoutRequest) {
    const id = `cs_test_fake_${crypto.randomUUID().replace(/-/g, "")}`;
    this.subscriptionSessions.set(id, r);
    return { id, url: `https://checkout.stripe.test/pay/${id}` };
  }

  /** Subscriptions cancelled through `cancelSubscription` (the fake's record of the DELETE call). */
  cancelled = new Set<string>();
  async cancelSubscription(subscriptionId: string) {
    this.cancelled.add(subscriptionId);
    return { status: "canceled" };
  }
  /** Stripe's retries ended without payment and the dashboard setting marks it unpaid. */
  subscriptionUnpaid(subscription: string) {
    return this.signed("customer.subscription.updated", {
      id: subscription,
      object: "subscription",
      status: "unpaid",
    });
  }

  async subscriptionForPayment(paymentIntent: string): Promise<SubscriptionRef | null> {
    const sub = this.paymentIntents.get(paymentIntent);
    return sub ? { subscription_id: sub, metadata: this.subscriptions.get(sub) ?? {} } : null;
  }

  /** Events shaped as Stripe sends them at STRIPE_API_VERSION, in test mode. */
  private async signed(type: string, object: Record<string, unknown>) {
    const body = JSON.stringify({
      id: `evt_fake_${crypto.randomUUID().replace(/-/g, "")}`,
      object: "event",
      api_version: STRIPE_API_VERSION,
      livemode: false,
      type,
      data: { object },
    });
    return { body, signature: await signStripePayload(body, this.webhookSecret) };
  }

  /** The customer pays: setup fee + first month. Returns the webhook and the subscription id. */
  async completeSubscription(sessionId: string) {
    const r = this.subscriptionSessions.get(sessionId);
    if (!r) throw new Error("unknown session");
    const subscription = `sub_fake_${crypto.randomUUID().replace(/-/g, "").slice(0, 16)}`;
    this.subscriptions.set(subscription, { ...r.metadata, product: r.product });
    return {
      subscription,
      ...(await this.signed("checkout.session.completed", {
        id: sessionId,
        object: "checkout.session",
        mode: "subscription",
        subscription,
        amount_total: Math.round((r.setup_fee_gbp + r.monthly_gbp) * 100),
        currency: "gbp",
        customer_email: r.customer_email,
        customer_details: { email: r.customer_email },
        metadata: { ...r.metadata, product: r.product },
        payment_status: "paid",
        livemode: false,
      })),
    };
  }
  /** An invoice paid on the subscription: the subscription sits under `parent` at this API version. */
  invoicePaid(subscription: string, amountGbp: number, first = false) {
    return this.signed("invoice.paid", {
      id: `in_fake_${crypto.randomUUID().replace(/-/g, "").slice(0, 16)}`,
      object: "invoice",
      parent: {
        type: "subscription_details",
        subscription_details: {
          subscription,
          metadata: this.subscriptions.get(subscription) ?? {},
        },
      },
      amount_paid: Math.round(amountGbp * 100),
      currency: "gbp",
      billing_reason: first ? "subscription_create" : "subscription_cycle",
      livemode: false,
    });
  }
  subscriptionDeleted(subscription: string) {
    return this.signed("customer.subscription.deleted", {
      id: subscription,
      object: "subscription",
      status: "canceled",
    });
  }
  /**
   * A refund on one of the subscription's charges: like Stripe's, the charge names only its payment, and
   * `amount_refunded` is the charge's running total. Pass `chargeId` to refund the same charge again.
   */
  async chargeRefunded(
    subscription: string,
    totalRefundedGbp: number,
    chargeId?: string,
    opts: { full?: boolean } = {},
  ) {
    const charge_id = chargeId ?? `ch_fake_${crypto.randomUUID().replace(/-/g, "").slice(0, 16)}`;
    let pi = this.chargeIntents.get(charge_id);
    if (!pi) {
      pi = `pi_fake_${crypto.randomUUID().replace(/-/g, "").slice(0, 16)}`;
      this.chargeIntents.set(charge_id, pi);
      this.paymentIntents.set(pi, subscription);
    }
    return {
      charge_id,
      ...(await this.signed("charge.refunded", {
        id: charge_id,
        object: "charge",
        amount_refunded: Math.round(totalRefundedGbp * 100),
        currency: "gbp",
        payment_intent: pi,
        metadata: {},
        refunded: opts.full === true,
        livemode: false,
      })),
    };
  }
  async createCheckout(r: CheckoutRequest) {
    const id = `cs_test_fake_${crypto.randomUUID().replace(/-/g, "")}`;
    this.sessions.set(id, r);
    return { id, url: `https://checkout.stripe.test/pay/${id}` };
  }
  async complete(
    sessionId: string,
    email = "customer@example.com",
  ): Promise<{ body: string; signature: string }> {
    const r = this.sessions.get(sessionId);
    if (!r) throw new Error("unknown session");
    const body = JSON.stringify({
      id: `evt_fake_${crypto.randomUUID().replace(/-/g, "")}`,
      object: "event",
      api_version: STRIPE_API_VERSION,
      livemode: false,
      type: "checkout.session.completed",
      data: {
        object: {
          id: sessionId,
          amount_total: Math.round(r.amount_gbp * 100),
          currency: "gbp",
          customer_email: r.customer_email ?? email,
          metadata: { ...r.metadata, product: r.product },
          payment_status: "paid",
        },
      },
    });
    return { body, signature: await signStripePayload(body, this.webhookSecret) };
  }
}

/**
 * REAL Stripe via the REST API (form-encoded, `Stripe-Version` pinned). Secret key = Worker secret; test
 * mode only (v2 rule 9: `assertStripeTestMode` runs before every call). Request shapes checked against
 * docs.stripe.com on 2026-12-05 (Create a Checkout Session; List invoice payments; Retrieve an invoice).
 */
export class StripeCheckout implements PaymentProvider {
  readonly name = "stripe";
  constructor(
    private readonly secretKey: string,
    private readonly fetchFn: typeof fetch = fetch,
  ) {}

  private headers(extra: Record<string, string> = {}) {
    assertStripeTestMode(this.secretKey);
    return {
      Authorization: `Bearer ${this.secretKey}`,
      "Stripe-Version": STRIPE_API_VERSION,
      ...extra,
    };
  }

  private async post(path: string, form: URLSearchParams, idempotencyKey?: string) {
    const res = await this.fetchFn(`https://api.stripe.com${path}`, {
      method: "POST",
      headers: this.headers({
        "Content-Type": "application/x-www-form-urlencoded",
        ...(idempotencyKey ? { "Idempotency-Key": idempotencyKey } : {}),
      }),
      body: form,
    });
    return { res, j: (await res.json()) as Record<string, unknown> };
  }

  private async get(path: string, query?: URLSearchParams) {
    const res = await this.fetchFn(
      `https://api.stripe.com${path}${query ? `?${query.toString()}` : ""}`,
      { method: "GET", headers: this.headers() },
    );
    const j = (await res.json()) as Record<string, unknown>;
    if (!res.ok) throw new Error(`Stripe: ${stripeError(j) ?? res.status}`);
    return j;
  }

  async createCheckout(r: CheckoutRequest) {
    const f = new URLSearchParams({
      mode: "payment",
      success_url: r.success_url,
      cancel_url: r.cancel_url,
      "line_items[0][quantity]": "1",
      "line_items[0][price_data][currency]": "gbp",
      "line_items[0][price_data][unit_amount]": String(Math.round(r.amount_gbp * 100)),
      "line_items[0][price_data][product_data][name]": r.description,
      "metadata[product]": r.product,
    });
    for (const [k, v] of Object.entries(r.metadata)) f.set(`metadata[${k}]`, v);
    if (r.customer_email) f.set("customer_email", r.customer_email);
    const { res, j } = await this.post("/v1/checkout/sessions", f);
    if (!res.ok || !j.id || !j.url) throw new Error(`Stripe: ${stripeError(j) ?? res.status}`);
    return { id: String(j.id), url: String(j.url) };
  }

  /**
   * Subscription-mode Checkout: a recurring monthly price plus a one-time setup fee (one-time line items
   * in subscription mode are on the first invoice only). Prices are inline (`price_data`), in pence, GBP.
   * The metadata goes on the session AND the subscription (`subscription_data.metadata`), so every later
   * invoice carries it under `parent.subscription_details.metadata`.
   */
  async createSubscriptionCheckout(r: SubscriptionCheckoutRequest) {
    const f = subscriptionCheckoutForm(r);
    const { res, j } = await this.post("/v1/checkout/sessions", f, r.idempotency_key);
    if (!res.ok || !j.id || !j.url) throw new Error(`Stripe: ${stripeError(j) ?? res.status}`);
    return { id: String(j.id), url: String(j.url) };
  }

  /** Cancel now: `DELETE /v1/subscriptions/{id}` (Stripe docs, 2026-12-05). Test mode only. */
  async cancelSubscription(subscriptionId: string): Promise<{ status: string }> {
    const res = await this.fetchFn(
      `https://api.stripe.com/v1/subscriptions/${encodeURIComponent(subscriptionId)}`,
      { method: "DELETE", headers: this.headers() },
    );
    const j = (await res.json()) as Record<string, unknown>;
    if (!res.ok) throw new Error(`Stripe: ${stripeError(j) ?? res.status}`);
    return { status: String(j.status ?? "unknown") };
  }

  /** PaymentIntent → its invoice payment → the invoice → `parent.subscription_details`. */
  async subscriptionForPayment(paymentIntent: string): Promise<SubscriptionRef | null> {
    const list = await this.get(
      "/v1/invoice_payments",
      new URLSearchParams({
        "payment[type]": "payment_intent",
        "payment[payment_intent]": paymentIntent,
        limit: "1",
      }),
    );
    const invoice = (list.data as { invoice?: string }[] | undefined)?.[0]?.invoice;
    if (!invoice) return null;
    const inv = await this.get(`/v1/invoices/${encodeURIComponent(invoice)}`);
    const sd = (
      inv.parent as {
        subscription_details?: {
          subscription?: string | { id: string };
          metadata?: Record<string, string> | null;
        } | null;
      } | null
    )?.subscription_details;
    const sub = typeof sd?.subscription === "string" ? sd.subscription : sd?.subscription?.id;
    return sub ? { subscription_id: sub, metadata: sd?.metadata ?? {} } : null;
  }
}

const stripeError = (j: Record<string, unknown>) =>
  (j.error as { message?: string } | undefined)?.message;

/** Stripe's metadata limits (docs): ≤ 50 keys, names ≤ 40 characters without brackets, values ≤ 500. */
function checkMetadata(m: Record<string, string>) {
  const keys = Object.keys(m);
  if (keys.length > 50) throw new Error("Stripe metadata: more than 50 keys");
  for (const k of keys) {
    if (k.length > 40 || /[[\]]/.test(k)) throw new Error(`Stripe metadata: bad key ${k}`);
    if ((m[k] ?? "").length > 500)
      throw new Error(`Stripe metadata: value of ${k} over 500 characters`);
  }
}

/** The form for a subscription-mode Checkout Session (exported for tests). */
export function subscriptionCheckoutForm(r: SubscriptionCheckoutRequest): URLSearchParams {
  const pence = (gbp: number) => {
    const p = Math.round(gbp * 100);
    if (!Number.isInteger(p) || p < 0) throw new Error(`bad amount £${gbp}`);
    return String(p);
  };
  if (!(r.monthly_gbp > 0)) throw new Error("a subscription needs a monthly price above £0");
  const meta = { ...r.metadata, product: r.product };
  checkMetadata(meta);
  const f = new URLSearchParams({
    mode: "subscription",
    success_url: r.success_url,
    cancel_url: r.cancel_url,
    customer_email: r.customer_email,
    "line_items[0][quantity]": "1",
    "line_items[0][price_data][currency]": "gbp",
    "line_items[0][price_data][unit_amount]": pence(r.monthly_gbp),
    "line_items[0][price_data][recurring][interval]": "month",
    "line_items[0][price_data][product_data][name]": r.description,
  });
  if (r.setup_fee_gbp > 0) {
    f.set("line_items[1][quantity]", "1");
    f.set("line_items[1][price_data][currency]", "gbp");
    f.set("line_items[1][price_data][unit_amount]", pence(r.setup_fee_gbp));
    f.set("line_items[1][price_data][product_data][name]", `Setup: ${r.description}`);
  }
  for (const [k, v] of Object.entries(meta)) {
    f.set(`metadata[${k}]`, v);
    f.set(`subscription_data[metadata][${k}]`, v);
  }
  return f;
}

/** v2 rule 9: Stripe runs in test mode only. Live keys are refused until Archie lifts this in code review. */
export function assertStripeTestMode(secretKey: string) {
  if (!secretKey.startsWith("sk_test_") && !secretKey.startsWith("rk_test_"))
    throw new Error("Stripe is test mode only in this build (v2 rule 9): use an sk_test_ key");
}
