import { rawOpportunity1 } from "@ae/config";
import { decide, expireDecisions, localWorkflowPort } from "@ae/infra";
import { lifecycleTick, salesLinkage } from "@ae/opportunity";
import { FakeStripe, signStripePayload } from "@ae/ports";
import type { DecisionRow, StoredTask } from "@ae/storage";
import { describe, expect, it } from "vitest";
import { createApp } from "./app.ts";
import { type Harness, opportunityHarness } from "./gates/opportunity-harness.ts";

/**
 * Sales linked to opportunities, end to end on the hosted graph: a touch of opportunity #1 is sent,
 * Archie makes a checkout link for it on the company page, the buyer pays (Stripe test mode, signed
 * webhook), and the payment lands in the sales ledger linked to that touch. That test payment is the
 * wire test: until it has come through, the opportunity can't enter distribute.
 */
const OPP = "opp_uk_gm_website_retainer_email";
const entity = (i: number) => String(41_000_000 + i);

function priced() {
  // biome-ignore lint/suspicious/noExplicitAny: a test sets the prices Archie will set.
  const raw = structuredClone(rawOpportunity1()) as Record<string, any>;
  raw.arms.price = [
    { arm: "P1", monthly_gbp: 49, assumed: false },
    { arm: "P2", monthly_gbp: 99, assumed: false },
  ];
  raw.route.offer.setup_gbp = 150;
  return raw;
}

async function world() {
  const h = await opportunityHarness({ raw: priced(), synthetic: false });
  const stripe = new FakeStripe("whsec_sales");
  const app = createApp({
    runtime: "node",
    storage: () => h.storage,
    decide: (t, d, e) => h.service.decide(t, d, e),
    payments: {
      provider: stripe,
      webhookSecret: "whsec_sales",
      publicBaseUrl: "https://sites.ejtech.example",
    },
    workflows: () => localWorkflowPort(h.service.workflows),
  });
  const json = (path: string, body: unknown) =>
    app.request(path, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    });
  const webhook = (w: { body: string; signature: string }) =>
    app.request("/webhooks/stripe", {
      method: "POST",
      headers: { "content-type": "application/json", "stripe-signature": w.signature },
      body: w.body,
    });
  return { h, stripe, app, json, webhook };
}

/** One touch of opportunity #1, sent (a dry run: the kill switch is on). */
async function sentTouch(h: Harness, i: number) {
  await h.seed(i);
  const t = (await h.service.startOpportunityTouch(entity(i), { holdout: false }))
    .task as StoredTask;
  await h.drain();
  await decide(h.dd, ((await h.card(t.task_id)) as DecisionRow).id, "approve", "archie");
  await h.drain();
  const [touch] = (await h.storage.touchesForBusiness(`gb-ch:${entity(i)}`)).filter(
    (x) => x.status === "sent",
  );
  if (!touch) throw new Error("no sent touch");
  return touch;
}

describe("sales linked to opportunities, end to end", () => {
  it("checkout link → test payment → the sale is linked to the touch, and distribute unlocks", async () => {
    const { h, stripe, app, json, webhook } = await world();
    await h.sign();
    const touch = await sentTouch(h, 1);
    expect(await salesLinkage(h.storage, OPP, 1)).toMatchObject({ linked: false });

    // Archie makes the checkout link on the company page.
    const view = (await (await app.request(`/api/sales/business/${entity(1)}`)).json()) as {
      touches: { touch_id: string; status: string }[];
    };
    expect(view.touches.map((t) => [t.touch_id, t.status])).toEqual([[touch.touch_id, "sent"]]);
    expect(JSON.stringify(view)).not.toMatch(/holdout/); // rule 22
    const made = await json("/api/sales/offer-links", { touch_id: touch.touch_id });
    expect(made.status).toBe(200);
    const { url, monthly_gbp, setup_gbp } = (await made.json()) as {
      url: string;
      monthly_gbp: number;
      setup_gbp: number;
    };
    const expectMonthly = touch.price_arm === "P2" ? 99 : 49;
    expect({ setup_gbp, monthly_gbp }).toEqual({ setup_gbp: 150, monthly_gbp: expectMonthly });
    const path = new URL(url).pathname;

    // The buyer opens it, sees the frozen price, and pays (Stripe test mode).
    const page = await (await app.request(path)).text();
    expect(page).toContain(`£150.00 setup, then £${expectMonthly.toFixed(2)} a month`);
    const go = await app.request(`/public${path}`, {
      method: "POST",
      body: new URLSearchParams({ name: "Sam", email: "sam@buyer.example", accept: "1" }),
    });
    expect(go.status).toBe(303);
    const session = go.headers.get("location")?.split("/").pop() ?? "";
    const paid = await stripe.completeSubscription(session);
    expect((await webhook(paid)).status).toBe(200);

    const [sale] = await h.storage.sales.forOpportunity(OPP, 1);
    expect(sale).toMatchObject({
      method: "offer_link",
      touch_id: touch.touch_id,
      price_arm: touch.price_arm,
      amount_gbp: 150 + expectMonthly,
      test_mode: true,
      synthetic: false,
      business_id: `gb-ch:${entity(1)}`,
    });
    // A replayed webhook changes nothing.
    await app.request("/webhooks/stripe", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "stripe-signature": await signStripePayload(paid.body, "whsec_sales"),
      },
      body: paid.body,
    });
    expect(await h.storage.sales.forOpportunity(OPP, 1)).toHaveLength(1);

    // That was the wire test: the opportunity is now linked.
    expect(await salesLinkage(h.storage, OPP, 1)).toMatchObject({ linked: true });

    // A renewal and a refund follow the first payment to the same touch.
    await webhook(await stripe.invoicePaid(paid.subscription, expectMonthly));
    await webhook(await stripe.chargeRefunded(paid.subscription, 150));
    const rows = await h.storage.sales.forOpportunity(OPP, 1);
    expect(rows.map((r) => [r.event, r.method, r.touch_id, r.amount_gbp])).toEqual([
      ["paid", "offer_link", touch.touch_id, 150 + expectMonthly],
      ["paid", "follows_sale", touch.touch_id, expectMonthly],
      ["refunded", "follows_sale", touch.touch_id, -150],
    ]);

    // Partial refunds on one charge: Stripe sends the running total each time. Two partials (£20,
    // then £30 more = £50 total) are both recorded, once each; a replayed event and a late copy of the
    // first total add nothing.
    const r1 = await stripe.chargeRefunded(paid.subscription, 20);
    expect((await webhook(r1)).status).toBe(200);
    const r2 = await stripe.chargeRefunded(paid.subscription, 50, r1.charge_id);
    expect((await webhook(r2)).status).toBe(200);
    expect((await webhook(r2)).status).toBe(200); // replay
    expect((await webhook(r1)).status).toBe(200); // the first total arriving again, late
    const partials = (await h.storage.sales.forOpportunity(OPP, 1)).filter((r) =>
      r.reference.startsWith(`${r1.charge_id}#`),
    );
    expect(partials.map((r) => [r.reference, r.amount_gbp]).sort()).toEqual([
      [`${r1.charge_id}#2000`, -20],
      [`${r1.charge_id}#5000`, -30],
    ]);
    expect(await h.storage.sales.refundedForCharge("stripe", r1.charge_id)).toBe(50);
    // Test-mode money never counts as the opportunity's revenue.
    const after = await h.storage.portfolio.opportunities.get(OPP, 1);
    expect(after?.stage).toBe("smoke_test");
  });

  it("the lifecycle moves into distribute only after the wire test", async () => {
    const { h, stripe, app, json, webhook } = await world();
    await h.sign();
    const touch = await sentTouch(h, 2);
    const c = (await h.storage.portfolio.opportunities.get(OPP, 1))?.config as Parameters<
      typeof lifecycleTick
    >[1]["config"];
    // Move to the end of build_minimum.
    const [first] = await h.storage.portfolio.stages.list(OPP, 1);
    const now = new Date(h.clock.t);
    await h.storage.portfolio.stages.exit({
      ...first,
      exited_at: now.toISOString(),
      spent_gbp: 0,
      exit_result: "passed",
      evidence: null,
    } as never);
    await h.storage.portfolio.stages.enter({
      opportunity_id: OPP,
      version: 1,
      stage: "build_minimum",
      entered_at: new Date(now.getTime() + 1).toISOString(),
      cap_gbp: c.stages.build_minimum.cap_gbp,
    });
    await h.storage.portfolio.opportunities.setStage(OPP, 1, "build_minimum");
    const later = new Date(now.getTime() + 30 * 86_400_000);
    const tick = () =>
      lifecycleTick(h.storage, { config: c, now: later, blocked: {}, problem_evidence: 0.5 });
    expect(await tick()).toMatchObject({
      kind: "blocked",
      to: "distribute",
      why: expect.stringContaining("wire test"),
    });

    const made = (await (
      await json("/api/sales/offer-links", { touch_id: touch.touch_id })
    ).json()) as { url: string };
    const path = new URL(made.url).pathname;
    const go = await app.request(`/public${path}`, {
      method: "POST",
      body: new URLSearchParams({ name: "Sam", email: "sam@buyer.example", accept: "1" }),
    });
    await webhook(
      await stripe.completeSubscription(go.headers.get("location")?.split("/").pop() ?? ""),
    );
    expect(await tick()).toMatchObject({ kind: "advance", to: "distribute" });
    expect((await h.storage.portfolio.opportunities.get(OPP, 1))?.stage).toBe("distribute");
  });

  it("a checkout link is refused while prices are unset, and an expired link can't be paid", async () => {
    const h = await opportunityHarness({ synthetic: false });
    await h.sign();
    const touch = await sentTouch(h, 3);
    const app = createApp({
      runtime: "node",
      storage: () => h.storage,
      decide: (t, d, e) => h.service.decide(t, d, e),
      payments: {
        provider: new FakeStripe("whsec_x"),
        webhookSecret: "whsec_x",
        publicBaseUrl: "https://sites.ejtech.example",
      },
    });
    const r = await app.request("/api/sales/offer-links", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ touch_id: touch.touch_id }),
    });
    expect(r.status).toBe(409);
    expect(((await r.json()) as { error: string }).error).toMatch(/setup fee/);

    const w = await world();
    await w.h.sign();
    const t2 = await sentTouch(w.h, 4);
    await w.h.storage.offerLinks.add({
      token: "expiredtoken0000000000000000000",
      touch_id: t2.touch_id,
      opportunity_id: OPP,
      version: 1,
      business_id: t2.business_id,
      price_arm: t2.price_arm,
      setup_gbp: 150,
      monthly_gbp: 49,
      synthetic: false,
      created_by: "archie",
      created_at: "2020-01-01T00:00:00.000Z",
      expires_at: "2020-01-31T00:00:00.000Z",
    });
    expect((await w.app.request("/claim/offer/expiredtoken0000000000000000000")).status).toBe(404);
    const post = await w.app.request("/public/claim/offer/expiredtoken0000000000000000000", {
      method: "POST",
      body: new URLSearchParams({ name: "Sam", email: "sam@buyer.example", accept: "1" }),
    });
    expect(post.status).toBe(404);
  });

  it("a claim from a letter's demo page, with no link, still links by the business's latest touch", async () => {
    const { h } = await world();
    await h.sign();
    const touch = await sentTouch(h, 5);
    // Stripe test mode may link to a dry-run touch; a live payment never does (sales-link tests).
    const { recordPayment } = await import("@ae/opportunity");
    await recordPayment(
      h.storage,
      {
        rail: "stripe",
        reference: "cs_test_demo_claim",
        payer: null,
        amount_gbp: 199,
        currency_amount: "199.00 GBP",
        dry_run: true,
        task_id: null,
      },
      { entity_id: entity(5), synthetic: false, at: new Date(h.clock.t).toISOString() },
    );
    const [sale] = await h.storage.sales.forOpportunity(OPP, 1);
    expect(sale).toMatchObject({ method: "business_window", touch_id: touch.touch_id });
    // Not the wire test: that has to come through the opportunity's own checkout (an offer link).
    expect((await salesLinkage(h.storage, OPP, 1)).linked).toBe(false);
  });

  it("a checkout charges only the signed config's price: a link whose amount doesn't match is refused", async () => {
    const { h, stripe, app, json } = await world();
    await h.sign();
    const touch = await sentTouch(h, 5);
    const made = (await (
      await json("/api/sales/offer-links", { touch_id: touch.touch_id })
    ).json()) as {
      token: string;
      url: string;
      setup_gbp: number;
      monthly_gbp: number;
    };
    const link = await h.storage.offerLinks.get(new URL(made.url).pathname.split("/").pop() ?? "");
    if (!link) throw new Error("no link");
    const pay = (token: string) =>
      app.request(`/public/claim/offer/${token}`, {
        method: "POST",
        body: new URLSearchParams({ name: "Sam", email: "sam@buyer.example", accept: "1" }),
      });

    // A link whose frozen monthly price differs from the signed config by 1p is refused: no checkout
    // session is made, the link stays unused, and one alert says why.
    const forged = { ...link, token: "A".repeat(43), monthly_gbp: link.monthly_gbp - 0.01 };
    await h.storage.offerLinks.add(forged);
    const before = stripe.subscriptionSessions.size;
    expect((await pay(forged.token)).status).toBe(404);
    expect(stripe.subscriptionSessions.size).toBe(before);
    expect((await h.storage.offerLinks.get(forged.token))?.used_at).toBeNull();
    const alerts = await h.storage.alerts.list({ unacknowledged: true, limit: 50 });
    expect(alerts.find((a) => a.kind === "sales")?.message).toMatch(
      /Checkout refused.*signed config says/,
    );

    // A setup fee that differs is refused too.
    const forgedSetup = { ...link, token: "B".repeat(43), setup_gbp: link.setup_gbp + 1 };
    await h.storage.offerLinks.add(forgedSetup);
    expect((await pay(forgedSetup.token)).status).toBe(404);

    // The genuine link charges exactly the signed amounts.
    expect((await pay(link.token)).status).toBe(303);
    const sent = [...stripe.subscriptionSessions.values()].at(-1);
    expect({ setup: sent?.setup_fee_gbp, monthly: sent?.monthly_gbp }).toEqual({
      setup: 150,
      monthly: touch.price_arm === "P2" ? 99 : 49,
    });
  });

  it("a checkout link for an opportunity that isn't signed can't be paid", async () => {
    const { h, stripe, app, json } = await world();
    await h.sign();
    const touch = await sentTouch(h, 6);
    const made = (await (
      await json("/api/sales/offer-links", { touch_id: touch.touch_id })
    ).json()) as {
      url: string;
    };
    const token = new URL(made.url).pathname.split("/").pop() ?? "";
    // The signature is withdrawn (the opportunity is no longer approved).
    await h.storage.portfolio.opportunities.setStatus(OPP, 1, "killed");
    const before = stripe.subscriptionSessions.size;
    const r = await app.request(`/public/claim/offer/${token}`, {
      method: "POST",
      body: new URLSearchParams({ name: "Sam", email: "sam@buyer.example", accept: "1" }),
    });
    expect(r.status).toBe(404);
    expect(stripe.subscriptionSessions.size).toBe(before);
  });
});

/**
 * Refunds only move money; a site comes down only when the subscription ends (Archie, 2026-12-05).
 * Each test starts from a paid claim whose site is live (status "published", what /s/<slug> serves).
 */
describe("refunds and the live site", () => {
  async function liveSite(i: number) {
    const w = await world();
    await w.h.sign();
    const touch = await sentTouch(w.h, i);
    const made = (await (
      await w.json("/api/sales/offer-links", { touch_id: touch.touch_id })
    ).json()) as {
      url: string;
    };
    const go = await w.app.request(`/public${new URL(made.url).pathname}`, {
      method: "POST",
      body: new URLSearchParams({ name: "Sam", email: "sam@buyer.example", accept: "1" }),
    });
    const paid = await w.stripe.completeSubscription(
      go.headers.get("location")?.split("/").pop() ?? "",
    );
    expect((await w.webhook(paid)).status).toBe(200);
    const claim = await w.h.storage.siteClaims.bySubscription(paid.subscription);
    if (!claim) throw new Error("no claim");
    await w.h.storage.siteClaims.update(claim.id, { status: "published" });
    const status = async () => (await w.h.storage.siteClaims.get(claim.id))?.status;
    const cards = async () =>
      (await w.h.storage.decisions.list({ type: "refund_site", limit: 50 })).filter((x) =>
        x.source_ref.startsWith(`refund:${claim.id}:`),
      );
    return { ...w, paid, claim, status, cards };
  }

  it("a partial refund only adjusts money: the site stays up and no card opens", async () => {
    const w = await liveSite(7);
    const r = await w.stripe.chargeRefunded(w.paid.subscription, 40);
    expect((await w.webhook(r)).status).toBe(200);
    expect(await w.status()).toBe("published");
    expect(await w.cards()).toHaveLength(0);
    expect(await w.h.storage.sales.refundedForCharge("stripe", r.charge_id)).toBe(40);
    expect(w.stripe.cancelled.size).toBe(0);
  });

  it("subscription deleted takes the site down; so does unpaid after Stripe's retries", async () => {
    const a = await liveSite(8);
    expect((await a.webhook(await a.stripe.subscriptionDeleted(a.paid.subscription))).status).toBe(
      200,
    );
    expect(await a.status()).toBe("cancelled");

    const b = await liveSite(9);
    expect((await b.webhook(await b.stripe.subscriptionUnpaid(b.paid.subscription))).status).toBe(
      200,
    );
    expect(await b.status()).toBe("cancelled");
    const alerts = await b.h.storage.alerts.list({ unacknowledged: true, limit: 50 });
    expect(
      alerts.some((x) => /unpaid after Stripe's retries; .* site is down/.test(x.message)),
    ).toBe(true);
  });

  it("a full refund on a running subscription opens one card and changes nothing until Archie answers", async () => {
    const w = await liveSite(10);
    const full = await w.stripe.chargeRefunded(w.paid.subscription, 199, undefined, { full: true });
    expect((await w.webhook(full)).status).toBe(200);
    expect((await w.webhook(full)).status).toBe(200); // a replay opens no second card
    const [card, ...more] = await w.cards();
    expect(more).toHaveLength(0);
    expect(card).toMatchObject({
      status: "open",
      safe_default: "leave_up",
      options: [{ key: "cancel_and_take_down" }, { key: "leave_up" }],
    });
    // Nothing has changed: the site is up and Stripe was not asked to cancel.
    expect(await w.status()).toBe("published");
    expect(w.stripe.cancelled.size).toBe(0);

    // Unanswered: the default leaves the site up, and is recorded as defaulted (rule 19).
    await expireDecisions({ ...w.h.dd, now: () => new Date(Date.now() + 73 * 3_600_000) });
    expect((await w.h.storage.decisions.get(card?.id ?? ""))?.status).toBe("defaulted");
    expect(await w.status()).toBe("published");
    expect(w.stripe.cancelled.size).toBe(0);
  });

  it("answering 'cancel and take the site down' cancels in Stripe; the site comes down on Stripe's deletion", async () => {
    const w = await liveSite(11);
    await w.webhook(
      await w.stripe.chargeRefunded(w.paid.subscription, 199, undefined, { full: true }),
    );
    const [card] = await w.cards();
    const r = await w.json(`/api/decisions/${card?.id}/decide`, { option: "cancel_and_take_down" });
    expect(r.status).toBe(200);
    expect([...w.stripe.cancelled]).toEqual([w.paid.subscription]);
    // Still up until Stripe confirms: the deletion event is the one path that takes it down.
    expect(await w.status()).toBe("published");
    await w.webhook(await w.stripe.subscriptionDeleted(w.paid.subscription));
    expect(await w.status()).toBe("cancelled");
  });
});
