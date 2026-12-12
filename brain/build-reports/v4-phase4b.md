---
title: v4 Phase 4b build report (compiled opportunity graphs on Workers, the draft card, Archie's Phase 4 items)
status: built in dry-run; gate passed; STOPPED for Archie
date: 2026-12-03
gate: docs/gates/v4-phase4b.md
---

# v4 Phase 4b: what was built

Everything ran in dry-run. Nothing external happened, and the kill switch stayed on.

## In plain English

### Your three items from the Phase 4 approval

1. **Footer.** The email footer and Smartlead's unsubscribe text now both say:

   > If you'd rather not hear from me again, just reply "stop" or "no thanks" and we won't contact you
   > again.

   - A test proves both pass the UK compliance pack, and that the pack itself is unchanged.
   - **One punctuation change from your wording:** "stop" is in double quotes, not single. The pack
     recognises `reply "stop"` exactly, and with single quotes it wouldn't match. If you'd rather keep
     single quotes, the pack has to change, and that's your call.
   - The line mixes "me" and "we". I kept your wording as written.
2. **Hosting (your option a).** The compiled graph now runs where runs can wait for days: the same
   `graph_run` workflow Cloudflare runs. So the first 50 real sends can go through it.
3. **Sales linked before `distribute`.** No opportunity can move into `distribute`, `serve` or `scale`
   until its sales are linked to it. It's checked in four places:
   - the compiler refuses;
   - the lifecycle's decision says "blocked";
   - the step that writes the move to the database refuses, whoever asks (the real lock);
   - starting a new touch refuses.

   The linking itself comes in the next phase. Until then nothing can enter `distribute`, by design.
   The smoke test isn't affected.

### How a touch works now

1. You approve a lead, as today.
2. If `OPPORTUNITY_GRAPH_ENABLED` is on and the lead is for email, it becomes a **touch of opportunity
   #1**:
   - it runs only if the config is signed at its current fingerprint and the opportunity is running;
   - it runs only if the company has a verified role address on its own website;
   - otherwise nothing starts, and an alert says why.
3. The graph runs: signal → brief → draft → fact check → compliance.
   - The model steps go through the cheaper Batch API. The run sleeps while the batch works and checks
     back every 30 minutes, for up to 24 hours.
   - If the batch never answers, the run fails and nothing is sent.
4. The run stops at **one "Email draft" card** on Needs you. The card shows:
   - the recipient;
   - the subject;
   - the whole email exactly as it will be sent, footer included;
   - the compliance result and the fact check;
   - which signed opportunity it belongs to.
5. You decide:
   - **Approve:** the run checks suppression and the 90-day cooldown again, then sends (a dry run while
     the kill switch is on).
   - **Edit:** your text is checked by compliance again and sent only if it still passes. For example,
     an edit that calls the email a "survey" is blocked.
   - **Reject:** nothing is sent.
   - **No answer in 6 days:** it rejects itself, recorded as "defaulted", never as your decision.
6. A kill switch pauses the run before its next step. A replayed or restarted run never sends twice.

## Things I found and fixed on the way

1. **On Cloudflare, your decision on a graph-run draft went to the wrong place.** The dashboard records
   your answer, and the next tick applies it. The tick sent it to the old runner, which can't resume a
   graph run. Fixed, with a test.
2. **Every hosted touch stopped at the cooldown.** The graph's 90-day check counted the touch's own task
   as "another draft in progress". The Phase 4 smoke test didn't catch it because its test task had no
   company on it. Fixed: the check now excludes the touch's own task, as the hand-built path does.
3. **Approving more than about 30 drafts in a minute would have lost the rest.** `send_email` allows 30
   sends a minute. Above that, the send was refused and the whole run failed, after you'd approved it.
   - Now a refused send records nothing, waits a minute and tries again.
   - A test approves 35 at once: all 35 are sent, none lost.

## What's where

| Piece | File |
|---|---|
| Hosting in the runtime (durable steps, batch and rate-limit waits, approval) | `packages/infra/src/graph-runtime.ts` |
| The core nodes and your draft decision, for the runtime | `packages/nodes/src/opportunity-host.ts` |
| A company → a touch's starting state (no model) | `packages/nodes/src/opportunity-host.ts` → `touchStartFor` |
| The "Email draft" card | `packages/infra/src/opportunity-draft.ts`; case in `decisions.ts`; dashboard `NeedsYou.tsx` |
| Starting touches, intake routing, the switch | `apps/agent-runner/src/service.ts` → `startOpportunityTouch`; `OPPORTUNITY_GRAPH_ENABLED` |
| Offer wording for the writer | `packages/config/src/offer-copy.json` (yours; marked assumed) |
| Sales-linked precondition | `packages/opportunity/src/sales-link.ts` |
| Wait limits | `packages/config/src/graph-policy.json` → `runtime` |
| Tests | `apps/api/src/opportunity-runtime.test.ts`, `packages/nodes/src/__tests__/footer.test.ts` |

## Choices I made (logged in `docs/decisions.md`)

1. **The hand-built path stays the default.** The compiled path is behind a switch,
   `OPPORTUNITY_GRAPH_ENABLED`, which also needs `GRAPH_ENGINE_ENABLED`. Turning it off sends new leads
   back to the old path; runs already started finish on the graph.
2. **Holdout sends take the same path as ranked ones.** That keeps them looking identical in review
   (decision D4). The card never shows holdout membership (rule 22).
3. **Your edits are checked by compliance, but not re-fact-checked by the model.** A model check could
   hold the send for up to a day, and the old path doesn't do it either. Logged as known bias 18.
4. **The price arm (P1 or P2) is fixed per company** by a hash of its number. It's stable and needs no
   model. The email doesn't state a price.
5. **The writer's offer wording now lives in `offer-copy.json`.** It's the same line the Phase 4 smoke
   test used, and it's marked assumed until you've read it.

## Your live-step list (also in `docs/live-cutover.md` Stage 6, items 10–13)

1. Set both price arms and the setup fee in `opportunity-1.json`, then sign it on its card. Signing is
   needed before any touch starts. The prices themselves only matter at `distribute`.
2. Run the real-model evals: `pnpm eval:nodes --real --yes`, with `ANTHROPIC_API_KEY` in `.dev.vars`.
   Commit the record, then deploy.
3. Smartlead:
   - take a plan with API access;
   - add the two keys in Controls → Keys;
   - set up the webhook;
   - link each inbox on Controls → Inboxes.
4. Google Postmaster Tools on every sending domain.
5. Branch protection with code-owner review.
6. Read `offer-copy.json`.
7. Set `GRAPH_ENGINE_ENABLED` and `OPPORTUNITY_GRAPH_ENABLED` to `"1"` in `wrangler.jsonc`, then deploy.
8. Turn the kill switch off when you're ready. Then approve the first 50 one by one on their "Email
   draft" cards.

## Next (after your approval)

**Link sales to opportunities.** Payments (Stripe, x402) need to carry the opportunity and touch they
came from, so `paid`, `revenue_gbp` and `margin_per_gbp` measure each opportunity's own money. That opens
the `distribute` lock.
