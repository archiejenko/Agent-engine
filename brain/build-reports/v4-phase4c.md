---
title: v4 Phase 4c build report (sales linked to opportunities; quote-normalised opt-out; footer)
status: built in dry-run; gate passed; STOPPED for Archie
date: 2026-12-04
gate: docs/gates/v4-phase4c.md
---

# v4 Phase 4c: what was built

Everything ran in dry-run with Stripe in test mode. Nothing external happened, and the kill switch
stayed on.

## In plain English

### Your two Phase 4b items

1. **The UK opt-out rule now ignores the style of quote marks.** Straight or curly, single or double:
   `reply 'stop'`, `reply “stop”` and `reply "stop"` all count.
   - This is the UK rule's version 2. The list of phrases it looks for hasn't changed, and the US rule
     is untouched.
   - Tests check that your footer passes with all four quote styles, and that an email with no opt-out
     wording is still refused.
2. **The footer and Smartlead's unsubscribe text** now read:

   > If you'd rather not hear from me again, just reply 'stop' or 'no thanks' and I won't contact you
   > again.

   If you've already set up Smartlead's unsubscribe text, copy this in.

### Sales linked to opportunities (what you asked for after Phase 4b)

**Every payment is now recorded as a sale and credited to the opportunity and email it came from.**
- **One door for money.** Every payment goes through one function: claim checkouts, renewals, refunds,
  cancellations, report and monitoring checkouts, and x402 calls. A test fails if any code writes a
  payment any other way.
- **A sales ledger.** Each payment gets one row saying which opportunity, which version, which email,
  how it was matched and why. It can't be edited or deleted. A replayed Stripe webhook changes nothing.
  A payment that can't be matched is kept, not lost, and an alert says why.
- **How a payment is matched to an email.** Fixed rules, no AI, in this order:
  1. the email the **checkout link** was made for (see below);
  2. the email task that earned the payment;
  3. the business's most recent email in the last 90 days.

  A real payment is never matched to a dry-run or simulated email. Refunds and renewals follow the
  payment they belong to.
- **Checkout links.** Open a company in **CRM**: there's a new list called "Opportunity emails and
  checkout links". Press **Make checkout link** next to an email and you get a link you can send in your
  reply.
  - It charges that opportunity's setup fee plus the monthly price for the email's price arm (P1 or
    P2), fixed when you make it.
  - It lasts 30 days, then stops working.
  - The payment comes back tagged with that email.
  - It's refused while the prices aren't set.
- **The lifecycle counts only its own money.** `paid`, revenue and margin now come only from sales
  matched to the opportunity. Test payments, simulated sales and holdout emails never count. Refunds are
  subtracted. "Paid" counts businesses, not payments.
- **What "linked" means now (your lock on `distribute`).** Two things must be true:
  - the opportunity's way of selling has a sales path in `sales-link.json`;
  - one **Stripe test payment** has come through its own checkout link on your deployment (the "wire
    test").

  So the lock opens on proof, not on a setting. Each new version of the config needs its own wire test.
  Until then, nothing enters `distribute`, exactly as before.

## Things for you to know

1. **One new public page: `/claim/offer/<link>`.** It sits next to the existing `/claim/<page>`
   checkout. A checkout has to be a page the buyer can open. The v3 rule says public pages stay as they
   are, so this is your call. Making a link is behind Access.
2. **The wire test needs Stage 6b first.** The real Stripe subscription checkout isn't built yet: it's
   waiting for the code to be checked against Stripe's current docs (Stage 6b in
   `docs/live-cutover.md`). Until that's done and the prices are set, the wire test can't run, so
   `distribute` stays locked.
3. **Opportunity #1's emails don't contain a checkout link.** A sale happens like this:
   1. the business replies;
   2. you reply with a checkout link from their CRM page.

   The emails say nothing about price, as decided in Phase 4b.
4. **I added one line to a safety test.** The "one decisions path" test (rule 18) lists every write the
   dashboard may make that isn't an approval. Making a checkout link is now on that list: it spends
   nothing and sends nothing, because you send the link yourself.
5. **Two new known biases** (`docs/known-biases.md`):
   - **19:** without a checkout link, the most recent email gets the credit;
   - **20:** price-arm results are only exact for checkout-link sales.

## What's where

| Piece | File |
|---|---|
| Matching payments to emails; the one door; "linked"; checkout links; the opportunity's money | `packages/opportunity/src/sales-link.ts` |
| The sales ledger and checkout links (storage) | migration `packages/storage/migrations/core/0037_v4_sales.sql`; `packages/storage/src/v4sales.ts` |
| Rules: the 90-day window, link lifetime, sales paths, x402 endpoints | `packages/config/src/sales-link.json` |
| Payment entry points | `packages/infra/src/claim.ts`, `packages/products/src/stripe-events.ts`, `apps/api/src/x402-route.ts` |
| Checkout link page and the dashboard routes | `packages/infra/src/claim.ts` (`startOfferClaim`); `apps/api/src/claim-route.ts` |
| The CRM list | `apps/dashboard/src/Sales.tsx` |
| The wire test, step by step | `docs/runbooks/sales-link.md` |
| Tests | `packages/opportunity/src/__tests__/sales-link.test.ts`, `apps/api/src/sales-link.test.ts`, `packages/nodes/src/__tests__/footer.test.ts` |

## Your steps (also `docs/live-cutover.md` Stage 6, items 11–12)

1. If you've already set up Smartlead, copy the new footer text into its unsubscribe setting.
2. Finish Stage 6b (the Stripe checkout checked against Stripe's docs, plus the webhook).
3. Set both monthly prices and the setup fee in `opportunity-1.json`, then sign the new version.
4. Run the wire test once: `docs/runbooks/sales-link.md`. It takes about 5 minutes.
5. Decide whether `/claim/offer/<link>` is OK as a public page.

## Next (after your approval)

The rest of **PLAN.md Phase 5: margin tracking and bandit allocators**:
- per-opportunity costs by stage;
- price arms learned from checkout-link sales (known bias 20);
- splitting sends across arms.
