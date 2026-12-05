import { describe, expect, it } from "vitest";
import {
  FakeStripe,
  guardedPayments,
  PaymentsPausedError,
  STRIPE_API_VERSION,
  StripeCheckout,
  StripeVersionError,
  signStripePayload,
  subscriptionCheckoutForm,
  toSubscriptionEvent,
  verifyStripeWebhook,
  WebhookSignatureError,
} from "./payments.ts";

it("Stripe webhooks: valid signatures pass; tampered, wrong-secret and stale ones fail", async () => {
  const s = new FakeStripe("whsec_test");
  const { id } = await s.createCheckout({
    product: "human_report",
    amount_gbp: 9,
    description: "Report",
    success_url: "https://x/ok",
    cancel_url: "https://x/no",
    metadata: { company_number: "01234567" },
  });
  const { body, signature } = await s.complete(id, "a@b.example");
  const ev = await verifyStripeWebhook(body, signature, "whsec_test");
  expect(ev).toMatchObject({
    session_id: id,
    amount_gbp: 9,
    customer_email: "a@b.example",
    metadata: { company_number: "01234567", product: "human_report" },
  });
  await expect(
    verifyStripeWebhook(
      body.replace('"amount_total":900', '"amount_total":1'),
      signature,
      "whsec_test",
    ),
  ).rejects.toThrow(WebhookSignatureError);
  await expect(verifyStripeWebhook(body, signature, "whsec_other")).rejects.toThrow(/mismatch/);
  const old = await signStripePayload(body, "whsec_test", Math.floor(Date.now() / 1000) - 3600);
  await expect(verifyStripeWebhook(body, old, "whsec_test")).rejects.toThrow(/too old/);
});

it("real Stripe Checkout sends a form-encoded session with GBP line item and metadata", async () => {
  let sent = "";
  const s = new StripeCheckout("sk_test_x", (async (_u: string, init?: RequestInit) => {
    sent = String(init?.body);
    return Response.json({ id: "cs_1", url: "https://checkout.stripe.com/c/cs_1" });
  }) as unknown as typeof fetch);
  expect(
    await s.createCheckout({
      product: "human_report",
      amount_gbp: 9,
      description: "Company check",
      success_url: "https://a",
      cancel_url: "https://b",
      metadata: { company_number: "01234567" },
    }),
  ).toEqual({ id: "cs_1", url: "https://checkout.stripe.com/c/cs_1" });
  expect(sent).toContain("line_items%5B0%5D%5Bprice_data%5D%5Bunit_amount%5D=900");
  expect(sent).toContain("metadata%5Bcompany_number%5D=01234567");
});

describe("guardedPayments (kill switch)", () => {
  it("refuses to create a checkout while the product can't be delivered", async () => {
    const inner = new FakeStripe("whsec_t");
    let allowed = false;
    const p = guardedPayments(inner, async () => allowed);
    const req = {
      product: "human_report" as const,
      amount_gbp: 9,
      description: "x",
      success_url: "http://x/thanks",
      cancel_url: "http://x/",
      metadata: {},
    };
    await expect(p.createCheckout(req)).rejects.toBeInstanceOf(PaymentsPausedError);
    allowed = true;
    await expect(p.createCheckout(req)).resolves.toHaveProperty("url");
  });
});

describe("Stripe subscription checkout (Stage 6b, API 2026-11-18.endive, test mode only)", () => {
  const req = {
    product: "claim_site" as const,
    setup_fee_gbp: 49,
    monthly_gbp: 15,
    description: "Your website",
    success_url: "https://pay.example/thanks",
    cancel_url: "https://pay.example/cancelled",
    customer_email: "owner@example.com",
    metadata: { claim_id: "claim_1", slug: "acme" },
    idempotency_key: "claim-checkout:claim_1",
  };

  it("builds a monthly recurring line, a one-off setup line, and metadata on the session and subscription", () => {
    const f = subscriptionCheckoutForm(req);
    expect(f.get("mode")).toBe("subscription");
    expect(f.get("line_items[0][price_data][unit_amount]")).toBe("1500");
    expect(f.get("line_items[0][price_data][recurring][interval]")).toBe("month");
    expect(f.get("line_items[0][price_data][currency]")).toBe("gbp");
    expect(f.get("line_items[1][price_data][unit_amount]")).toBe("4900");
    expect(f.has("line_items[1][price_data][recurring][interval]")).toBe(false);
    expect(f.get("metadata[claim_id]")).toBe("claim_1");
    expect(f.get("subscription_data[metadata][claim_id]")).toBe("claim_1");
    expect(f.get("subscription_data[metadata][product]")).toBe("claim_site");
    expect(f.get("customer_email")).toBe("owner@example.com");
    // No setup fee → no second line.
    expect(
      subscriptionCheckoutForm({ ...req, setup_fee_gbp: 0 }).has("line_items[1][quantity]"),
    ).toBe(false);
    expect(() => subscriptionCheckoutForm({ ...req, monthly_gbp: 0 })).toThrow(/monthly/);
    expect(() => subscriptionCheckoutForm({ ...req, metadata: { "bad[key]": "x" } })).toThrow(
      /bad key/,
    );
    expect(() => subscriptionCheckoutForm({ ...req, metadata: { k: "x".repeat(501) } })).toThrow(
      /500/,
    );
  });

  it("sends the pinned Stripe-Version, the idempotency key and the test key; refuses live keys before any call", async () => {
    const calls: { url: string; init?: RequestInit }[] = [];
    const fetchFn = (async (url: string, init?: RequestInit) => {
      calls.push({ url, init });
      return Response.json({ id: "cs_test_1", url: "https://checkout.stripe.com/c/pay/cs_test_1" });
    }) as unknown as typeof fetch;
    const s = new StripeCheckout("sk_test_x", fetchFn);
    expect(await s.createSubscriptionCheckout(req)).toEqual({
      id: "cs_test_1",
      url: "https://checkout.stripe.com/c/pay/cs_test_1",
    });
    const h = calls[0]?.init?.headers as Record<string, string>;
    expect(calls[0]?.url).toBe("https://api.stripe.com/v1/checkout/sessions");
    expect(h["Stripe-Version"]).toBe(STRIPE_API_VERSION);
    expect(h["Idempotency-Key"]).toBe("claim-checkout:claim_1");
    expect(h.Authorization).toBe("Bearer sk_test_x");
    expect(String(calls[0]?.init?.body)).toContain("mode=subscription");

    const live = new StripeCheckout("sk_live_x", fetchFn);
    await expect(live.createSubscriptionCheckout(req)).rejects.toThrow(/test mode only/);
    expect(calls).toHaveLength(1);
  });

  it("traces a refunded payment to its subscription: invoice_payments → invoice.parent", async () => {
    const urls: string[] = [];
    const fetchFn = (async (url: string) => {
      urls.push(url);
      if (url.includes("/v1/invoice_payments"))
        return Response.json({ object: "list", data: [{ invoice: "in_9" }] });
      return Response.json({
        id: "in_9",
        parent: {
          type: "subscription_details",
          subscription_details: { subscription: "sub_9", metadata: { claim_id: "claim_9" } },
        },
      });
    }) as unknown as typeof fetch;
    const ref = await new StripeCheckout("sk_test_x", fetchFn).subscriptionForPayment("pi_9");
    expect(ref).toEqual({ subscription_id: "sub_9", metadata: { claim_id: "claim_9" } });
    const q = new URL(urls[0] ?? "").searchParams;
    expect(q.get("payment[type]")).toBe("payment_intent");
    expect(q.get("payment[payment_intent]")).toBe("pi_9");
    expect(urls[1]).toBe("https://api.stripe.com/v1/invoices/in_9");
    // No invoice for the payment → null, not a guess.
    const none = new StripeCheckout("sk_test_x", (async () =>
      Response.json({ data: [] })) as unknown as typeof fetch);
    expect(await none.subscriptionForPayment("pi_x")).toBeNull();
  });

  it("maps events at the pinned version, refuses any other version, and reads test mode from livemode", async () => {
    const stripe = new FakeStripe("whsec_t");
    const { id } = await stripe.createSubscriptionCheckout(req);
    const done = await stripe.completeSubscription(id);
    expect(toSubscriptionEvent(done.body)).toMatchObject({
      kind: "checkout_completed",
      subscription_id: done.subscription,
      amount_gbp: 64,
      metadata: { claim_id: "claim_1", product: "claim_site" },
      livemode: false,
    });
    const inv = await stripe.invoicePaid(done.subscription, 15);
    expect(toSubscriptionEvent(inv.body)).toMatchObject({
      kind: "invoice_paid",
      subscription_id: done.subscription,
      first_invoice: false,
      metadata: { claim_id: "claim_1" },
    });
    const refund = await stripe.chargeRefunded(done.subscription, 15);
    const rev = toSubscriptionEvent(refund.body);
    expect(rev).toMatchObject({ kind: "charge_refunded", subscription_id: null });
    if (rev?.kind !== "charge_refunded" || !rev.payment_intent)
      throw new Error("no payment intent");
    expect(await stripe.subscriptionForPayment(rev.payment_intent)).toMatchObject({
      subscription_id: done.subscription,
      metadata: { claim_id: "claim_1" },
    });

    // An endpoint left at another version is refused loudly, not misread.
    const other = done.body.replace(STRIPE_API_VERSION, "2025-03-31.basil");
    expect(() => toSubscriptionEvent(other)).toThrow(StripeVersionError);
    // A live-mode event says so (an invoice id carries no test marker).
    expect(
      toSubscriptionEvent(inv.body.replace('"livemode":false', '"livemode":true')),
    ).toMatchObject({ livemode: true });
    // An unpaid checkout (e.g. a delayed payment method) isn't a sale yet.
    expect(
      toSubscriptionEvent(
        done.body.replace('"payment_status":"paid"', '"payment_status":"unpaid"'),
      ),
    ).toBeNull();
  });

  it("maps 'unpaid after retries' and a full refund; other subscription updates are ignored", async () => {
    const stripe = new FakeStripe("whsec_t");
    expect(toSubscriptionEvent((await stripe.subscriptionUnpaid("sub_1")).body)).toMatchObject({
      kind: "subscription_unpaid",
      subscription_id: "sub_1",
    });
    const pastDue = (await stripe.subscriptionUnpaid("sub_1")).body.replace(
      '"status":"unpaid"',
      '"status":"past_due"',
    );
    expect(toSubscriptionEvent(pastDue)).toBeNull();
    const partial = await stripe.chargeRefunded("sub_1", 5);
    expect(toSubscriptionEvent(partial.body)).toMatchObject({ fully_refunded: false });
    const full = await stripe.chargeRefunded("sub_1", 64, undefined, { full: true });
    expect(toSubscriptionEvent(full.body)).toMatchObject({ fully_refunded: true });
  });

  it("cancels a subscription with DELETE at the pinned version; live keys are refused first", async () => {
    const calls: { url: string; init?: RequestInit }[] = [];
    const fetchFn = (async (url: string, init?: RequestInit) => {
      calls.push({ url, init });
      return Response.json({ id: "sub_9", status: "canceled" });
    }) as unknown as typeof fetch;
    expect(await new StripeCheckout("sk_test_x", fetchFn).cancelSubscription("sub_9")).toEqual({
      status: "canceled",
    });
    expect(calls[0]?.url).toBe("https://api.stripe.com/v1/subscriptions/sub_9");
    expect(calls[0]?.init?.method).toBe("DELETE");
    expect(((calls[0]?.init?.headers ?? {}) as Record<string, string>)["Stripe-Version"]).toBe(
      STRIPE_API_VERSION,
    );
    await expect(
      new StripeCheckout("sk_live_x", fetchFn).cancelSubscription("sub_9"),
    ).rejects.toThrow(/test mode only/);
    expect(calls).toHaveLength(1);
  });
});
