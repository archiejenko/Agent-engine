# Runbook: linking sales to an opportunity (the wire test)

**What this is for.** No opportunity can move into `distribute` until a test payment has come through
its own checkout and landed against it. That one payment is the **wire test**. It proves, on your real
deployment, that a payment carries the opportunity and email it came from, so `paid`, `revenue_gbp`
and `margin_per_gbp` count that opportunity's own money.

Everything here is in **Stripe test mode**. Test payments never count as revenue.

## Before you start

1. **Stage 6b of `docs/live-cutover.md` is done.** The real Stripe subscription checkout
   (`StripeCheckout.createSubscriptionCheckout`) is checked against Stripe's docs and built, and the
   webhook is set up with all four events.
2. **The prices are set and signed.** In `packages/config/src/opportunity-1.json`, set:
   - `route.offer.setup_gbp`;
   - both `arms.price[].monthly_gbp`, with `assumed: false`.

   Then sign the new version on its card. A checkout link is refused while either price is missing.
3. **At least one email from the opportunity has been sent.** A dry run is fine: the kill switch can
   stay on.
4. **`/claim/*` and `/public/claim/*` on the claim-sites host reach the Worker without Access.** This
   is the same routing as Stage 6b. The checkout link lives at `/claim/offer/<link>`.

## The wire test (about 5 minutes)

1. Open **CRM**, then the company that email went to. Under **"Opportunity emails and checkout
   links"**, press **Make checkout link** next to the email.
   - The link charges that opportunity's setup fee plus the monthly price for the email's price arm
     (P1 or P2).
   - The price is fixed when you make the link. It expires after 30 days (`sales-link.json`).
2. Open the link in a private window. Check the company name and price, fill in a test name and an
   email address you own, tick the terms box and continue.
3. Pay with Stripe's test card.
4. Check the payment arrived:
   - **CRM** shows the claim.
   - `GET /api/sales/opportunity/opp_uk_gm_website_retainer_email/<version>` shows the sale with
     `method: "offer_link"`, the email's touch id and `test_mode: true`.
   - `linkage.linked` is `true`.
5. Cancel the test subscription in Stripe. The cancellation is recorded against the same email.

From then on that version of the opportunity counts as linked. When `build_minimum` ends, it can move
into `distribute`. **A new version of the config needs its own wire test.**

## Using checkout links for real

When a business replies wanting to go ahead, make a checkout link for the email they replied to and
send it in your reply. Their payment, renewals and any refund are linked to that email and its
opportunity.

A payment that arrives without a link is still linked automatically when it can be. That covers a
claim from a letter's sample page, for example. The rules, in order:
1. the email the checkout link was made for;
2. the email task that earned the claim;
3. the most recent email sent to that business in the last 90 days.

Only a checkout link counts as the wire test.

A payment that can't be linked is kept, not lost, and an alert says why.

## If something looks wrong

- **"Not made: the setup fee isn't set…"**: set the prices and sign the new version (step 2 above).
- **The sale shows `method: "unlinked"`**: the checkout didn't carry the email. Check the Stripe
  webhook sends `checkout.session.completed` with the session's `metadata`.
- **Linked, but `distribute` still blocked**: a different reason is shown, for example prices still
  marked assumed, or `build_minimum` hasn't run its days.
