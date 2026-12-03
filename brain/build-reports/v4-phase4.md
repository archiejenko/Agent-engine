---
title: v4 Phase 4 build report (opportunity compiler, lifecycle, opportunity #1, Archie's five additions)
status: built in dry-run; gate passed; STOPPED for Archie
date: 2026-12-03
plan: brain/build-reports/v4-phase4-plan.md
gate: docs/gates/v4-phase4.md
---

# v4 Phase 4: what was built

Everything ran in dry-run. Nothing external happened. The kill switch stayed on.

## In plain English

- **An opportunity is now a signed config.** You approve one JSON file per opportunity
  (`packages/config/src/opportunity-1.json` for #1). The engine turns it into a graph the same way
  every time, so the same config always gives the same graph and the same fingerprint (hash).
  - Approving the card **is** signing that exact config.
  - If anyone changes the config, it's a new version and needs a new card.
- **Each opportunity moves through stages by its own rules:** smoke test → build minimum →
  distribute → serve → scale.
  - The rules are short formulas like `positive_replies >= 2`. The engine reads them with a small
    grammar and never runs them as code.
  - Before anything is killed, a fixed table works out why it failed: too little data, wrong channel,
    weak offer, cost to serve too high, or no demand.
  - Every stage exit writes down the assets the opportunity leaves behind.
- **Opportunity #1** is today's website path written as a config:
  - Greater Manchester limited companies, matched to Companies House, 5–100 staff;
  - the "no modern website" signal, cold email, open lane, no Exa;
  - budget £150, at most £10 a day.
  - **Both prices and the setup fee are yours to set.** Until you do, it can run its smoke test but
    can't enter `distribute`.
- **The compiled graph ran 50 touches end to end in dry-run**, each through:
  1. signal;
  2. brief;
  3. draft;
  4. fact check;
  5. compliance;
  6. your approval (D1);
  7. suppression;
  8. 90-day cooldown;
  9. send.

  Every guardrail held. The graph itself stopped:
  - a company with no signal;
  - a company that had opted out;
  - a company suppressed while its draft waited for you;
  - a company contacted inside 90 days.
- **Your five additions** were built first (commits b542303, b8048e2, c893955). Each has tests on the
  gate:
  1. one suppression function from every surface;
  2. the sweep re-reads every campaign;
  3. hostile replies count as complaints, plus the weekly Postmaster card;
  4. the real-model eval run must happen before the first live send;
  5. the Controls → Inboxes linking screen.

## What's where

| Piece | File |
|---|---|
| Config schema | `packages/contracts/src/opportunity-config.ts` |
| Opportunity #1 | `packages/config/src/opportunity-1.json` (`loadOpportunity1`, `rawOpportunity1`) |
| Rule grammar (parsed, never `eval`ed) | `packages/opportunity/src/expr.ts`, metric names in `metrics.ts` |
| Opportunity compiler | `packages/opportunity/src/compile-config.ts` |
| Lifecycle + `diagnose_failure` (§5.4) | `packages/opportunity/src/lifecycle.ts`; thresholds `packages/config/src/lifecycle.json` |
| Proposed portfolio row | `packages/opportunity/src/register.ts` |
| Signing card (`opportunity_contract`) | `packages/infra/src/opportunity-contract.ts`, case in `decisions.ts` |
| Bindings: core nodes on the one interpreter | `packages/nodes/src/graph-bindings.ts` |
| Storage (stages, diagnoses, assets, approve, breaker counts) | `packages/storage/src/v4.ts` (tables from migration 0032; no new migration) |
| Graph compiler: core nodes count as writer and checker | `packages/graph/src/compiler.ts` rule 8 |
| Gate | `apps/api/src/gates/v4-phase4.ts`, `pnpm gate:v4 --phase 4` |

## Choices I made (logged in `docs/decisions.md`)

1. **"No cap may exceed the global daily cap"** is checked as: the config's `daily_max_gbp` must be at
   or below `infra.json` → `caps.global_per_day_gbp` (£20).
   - Stage caps are totals over weeks, so they're checked against the budget instead. Stage caps must
     add up to the budget or less.
   - The plan's own example (distribute £75) only makes sense read this way.
2. **The compiled graph covers one company and ends at `send`.**
   - Replies arrive per inbox on the shared inbound path (Smartlead webhook / inbox → `handle_reply`
     → the one `suppress()`), which already serves every touch.
   - With a reply wait inside, the graph was 12 deep. The graph policy's limit is 10, and that limit is
     part of the safety layer, so I didn't raise it.
   - `measure` runs per opportunity, in the lifecycle tick, not once per company.
   - Choosing the companies (the segment filters) is deterministic code that runs before the graph.
3. **Order inside the graph:**
   1. `comply` comes before your approval.
   2. Only `suppression_check` and `contact_cooldown` sit between the approval and `send`.

   That's what the L1 rule requires ("an approval right before every external node"), and it means you
   never approve a draft that compliance would block.
4. **The graph compiler's "checker before send" rule** now counts:
   - `write_message@*` and `brief@*` as writers;
   - `verify@*` as their checker.

   Before, it only recognised the old writer and checker roles, so a v4 graph could have skipped the
   fact check without the compiler noticing. A test now proves it refuses that.
5. **A stage with no pass rule** (build minimum) passes when its days run out without failing.
6. **"Too little data" can extend a stage once**, and only when the stage ran out. A kill rule still
   kills, with the diagnosis recorded.
7. **A rule that names a metric the engine doesn't have fails closed:** nothing moves, and the error is
   reported.
8. **Channel benchmark:** cold email reply rate 3%, used by the diagnosis table. It's **assumed**
   (rule 23) until real outcomes replace it.

## Findings for you

1. **Your email footer's opt-out line doesn't pass the UK compliance pack.**
   - The footer says "just reply 'no thanks'". The pack's opt-out check looks for "opt out",
     "unsubscribe", "no more emails" or "reply stop".
   - Replying "no thanks" does work: it's on the reply-handling opt-out list. But `comply` blocks the
     message, so **every send on the compiled path is blocked until this is settled.** The old
     hand-built path doesn't run this check on the composed footer, which is why it never showed up.
   - Your call, since one is your copy and the other is the safety layer:
     - **(a)** reword the footer, e.g. "…just reply 'stop' or 'no thanks'…" (recommended: no pack
       change); or
     - **(b)** approve adding "reply 'no thanks'" to the pack's patterns.
   - `smartlead.json` → `unsubscribe_text` has the same wording.
2. **Paid and revenue aren't linked to v4 opportunities yet.**
   - Payments (Stripe, x402) still land in the old ledger, which has no v4 opportunity id. Until
     they're linked, `paid` is 0 unless it's passed in, and `revenue_gbp` comes from the opportunity
     row.
   - This doesn't affect the smoke test, whose exit rules use replies.
   - It must be linked before `distribute`, whose rules use `paid` and `margin_per_gbp`. Logged as a
     known bias.

## Not done: before the live step

**The compiled graph doesn't run inside the Workers runtime yet.**

- Today it runs on the one interpreter (`runGraph`) with the new bindings, which is what the gate
  tests.
- To send live through it on your deployment, it needs to be hosted where runs can wait for days:
  - core nodes run through the injected node runner;
  - a node waiting on a model batch sleeps and resumes;
  - **the approval step opens a draft card for opportunity drafts**. Today the runtime's approval step
    is tied to the old playbook code.
- That's a real piece of work, so I didn't squeeze it into this gate.
- Two ways to do the first 50 real sends:
  - **(a)** I build that hosting next, then the 50 sends go through the compiled graph (recommended:
    the plan's intent);
  - **(b)** the first 50 go through the hand-built `sme_outreach` fallback, which already runs on the
    Worker, and the compiled path follows.

## Your live-step list (also in `docs/live-cutover.md` Stage 6, items 7–11)

1. Set both price arms and the setup fee in `opportunity-1.json`, then sign it on its card.
2. Settle the footer wording (finding 1).
3. Run the real-model evals:
   - `pnpm eval:nodes --real` shows the estimate (about £4);
   - `pnpm eval:nodes --real --yes` with `ANTHROPIC_API_KEY` in `.dev.vars`;
   - commit the record and deploy.
4. Smartlead:
   - take a plan with API access;
   - put `SMARTLEAD_API_KEY` and `SMARTLEAD_WEBHOOK_SECRET` in Controls → Keys;
   - set up the webhook and the Bypass hostname;
   - link each inbox on Controls → Inboxes.
5. Google Postmaster Tools on every sending domain.
6. Branch protection with code-owner review on (from the Phase 2 approval).
7. Choose (a) or (b) above. Then approve the first 50 real sends one by one (D1, S2's lower bound).
