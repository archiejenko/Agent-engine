# Outbound phase 6: send and reply

Plan: `PLAN-outbound.md` §9 and §11 Phase 6 (approved 2026-12-05). Checks: `pnpm gate:outbound --phase 6`
→ `docs/gates/outbound-phase-6-checks.md` (9/9 passed). Fakes only: **£0 external spend**.

## What was built
- **Every send carries its outbound fields.** A touch now records:
  - its origin (icp, signal or local);
  - the contact and whether it's a named person or a role address (info@);
  - the offer;
  - the signals and sources behind it;
  - for a named person, your LIA reference.
  `prepareOutboundTouch` builds this from a lead that is `enriched`. At send time it re-reads two things:
  that the address is still verified valid, and that the comply pre-check still passes. A named person
  without an LIA is refused here **and again** in `send@1`, before the allocation gate or any call.
- **Capacity comes from the inboxes.** Each inbox's sends left today are:
  - its warm-up limit, capped by Smartlead's own limit;
  - 0 when a breaker paused the inbox;
  - minus the leads already queued from it today.
  This is the **same rule the Smartlead sender uses**, so the inbox a touch names is the one that will
  send. The Send queue page has a new "Inboxes today" card.
- **Reply agent.** Every 5 minutes the scheduled `replies` job does three things:
  - It classifies each reply not yet classified: rules first, and the model only when no rule matched.
    Replies older than 5 minutes when classified are counted as late.
  - An opt-out is suppressed at once through the one suppression function. That function now also
    **holds the business's waiting lead**, so nothing else goes to it.
  - A question is answered by **`answer_reply@1`**, using only verified facts. Every sentence must cite a
    fact we hold. If one sentence doesn't, the whole answer goes to you instead (all or nothing).
- **Pricing questions** (discount, cheaper and the other words in `send-rules.json`) go to you **before**
  any model call.
- **A positive reply** gets one of these, in order:
  1. the booking link, if you set one;
  2. otherwise the checkout link of the email's priced, ready offer;
  3. otherwise it goes to you.
- **Reply sending follows the autonomy ladder (your decision D5):**
  - R0: drafts only;
  - D1: you approve each reply;
  - S2: sends, with a sample reviewed;
  - V3: sends.
- **Customer accounts.** The CRM company page has an account panel showing:
  - lifetime value (real payments less refunds);
  - the offers bought;
  - whether a cross-sell is allowed. It is allowed at most **once per 60 days** (day 59 refused, day 60
    allowed), only to paying customers, and only for the next ready offer they haven't bought.
- **Origin bandit** (I'd said in the Phase 5 report that it would come with Phase 6). The split stays
  40/30/30 until **every** origin has 200 real sends. After that:
  - each origin keeps at least 10%;
  - the rest follows margin per £ ((money in − spend) ÷ spend), read from the ledger only.
  Synthetic, holdout and test-mode rows never count. The Send queue page says which split is in force and
  why.

## Protocol
| Check | Result |
|---|---|
| `pnpm check` (typecheck + lint + tests) | pass |
| Full suite | **174 files, 1,462 tests passed, 0 skipped** (before: 172 files, 1,426) |
| Pass + fail test per new rule | yes: `send-reply.test.ts` (24 tests) has a pass and a fail for: outbound fields and LIA, capacity, breaker, classify window, fact-only answers, pricing, opt-out hold, positive next step, ladder, cross-sell window, origin split |
| Hard-gate test | still passes; a touch is prepared only from an `enriched` allocation, and the LIA refusal in `send@1` comes before the gate and records nothing |
| Architecture tests | pass, with 7 new (`outbound Phase 6: send and reply`): capacity uses the sender's rule; send@1 refuses a named person without an LIA before any call; pricing is checked before the answer model; answers are all or nothing; every suppression holds the waiting lead; cross-sells are logged only through `recordCrossSell`; the reply agent and customer code never send or spend |
| Existing I3 (Smartlead) suite | unchanged and green: all 10 describe blocks, 30 tests (listed in the checks file) |
| Migrations up/down + placement | no migration this phase (the touch columns came with 0043/0044); placement test passes; **prod-copy rehearsal** `pnpm rehearse:prod` passed |
| End-to-end smoke on fakes | pass: enriched lead → prepared touch → `send@1` (dry run) → reply → classified → opt-out suppressed and lead held. The existing v4 smoke tests pass with the two changes below |
| Eval set (fakes) | new `answer_reply` set, 9 cases, all pass (fact-cited answers accepted; uncited, unknown-fact and wrong-number answers blocked; pricing never reaches the model) |
| Cost on fakes ≤ 1.5× estimate | pass: `answer_reply` £0.0013 per run against a £0.01 estimate. Every other new step is deterministic (£0) |
| Paid calls carry a cap | no new paid tool. `answer_reply` is a model call under the existing realtime caps |
| UI at 390 px | account panel (customer, not a customer, error) and the inboxes card: no sideways scroll (`tests/outbound-account-ui.test.ts`). Screens are in `docs/screens/outbound-6/` |
| CI | green: https://github.com/archiejenko/Agent-engine/actions/runs/47648945742 (commit b149a78) |

## Changed old tests (why)
- `nodes/evals.test`: 19 eval sets (was 18), because `answer_reply` was added.
- `graph/nodes.test`: the catalogue lists `answer_reply@1`, and the realtime list is now handle_reply,
  answer_reply, icp_research (title updated to match).
- `structured-output.test`: `ANSWER_PROMPT`'s schema is registered (and has no `maxItems`; the 6-sentence
  cap is in code).
- `smoke.test`: the second send to a company that opted out now stops with `not_allocated` (was
  `suppressed_at_send`). Its lead is now held when it opts out, so the allocation gate refuses first. The
  send-time suppression re-check is still tested on its own ("an address suppressed after comply ran is
  refused at send time").
- `compiled-smoke.test`: the same company now stops at the `allocation` step (was `comply`), for the same
  reason.
- `send-reply.test` (new this phase) "limit minus today's queued leads": the test's clock is now pinned to
  its own date. It failed once the real date passed the test's fixed date, because fake leads are stamped
  with the real clock. The rule didn't change.

## Deviations
- **Replies aren't sent automatically.** The ladder is a pure mapping (rung → mode). With dry-run on
  (rule 9), every answer stays a draft. Wiring it to a live reply send is Phase 9 work.
- **Pricing questions** go to you as "to_archie" through the existing reply routing. No new decision type
  was added.
- **The older `post_reply` / interested-reply path** still runs as before. `answer_reply` is used by the
  reply agent's question route. Merging the two is left for when real replies exist.
- **No booking link** is set, so positive replies get the checkout link (known bias #38).
- Tags still can't be pushed from this session: `outbound-phase-6` is a local tag.

## Anything you need to do
Nothing now. Optional: a booking link (calendar URL) for `reply.booking_url` in `send-rules.json`, if you'd
rather take a call before payment. The LIA reference is still needed before named people are emailed
(Phase 9).
