---
title: v4 Phase 4 plan (opportunity compiler, opportunity #1 end to end, Archie's five additions)
status: approved to build 2026-12-02 (Phase 3 gate approved; additions 1–5 from Archie folded in); gate pending
date: 2026-12-02
---

# v4 Phase 4: the opportunity compiler and opportunity #1

Phase 4 of `PLAN.md` §8, with Archie's five additions of 2026-12-02. **Everything stays dry-run until the
live step, which Archie runs on his deployment** (rule 9). At the gate, `pnpm gate:v4 --phase 4` writes
`docs/gates/v4-phase4.md`, and I stop for Archie.

## 1. What PLAN.md asks for

1. **Opportunity config + compiler.**
   - The config schema from `PLAN.md` §4 goes in `packages/contracts/src/opportunity-config.ts`.
   - The compiler turns a config into a GraphSpec from its route's and channel's template graphs. It's
     deterministic: the same config always gives the same graph hash.
   - It refuses a config whose stage caps add up to more than the budget, whose caps exceed the global
     daily cap, whose exit or kill rules don't parse, or whose prices are null or assumed (that last one
     blocks `distribute` only).
2. **Lifecycle state machine** (`packages/opportunity/src/lifecycle.ts`): stage exits, kill rules,
   `diagnose_failure` (the §5.4 table) and assets on every exit.
   - Exit and kill rules use the tiny expression grammar. It's parsed, never `eval`ed.
3. **Opportunity #1:**
   - UK, Greater Manchester, **limited companies matched to Companies House only**;
   - the "no modern website" signal;
   - the claim-this-site retainer at two monthly price arms (Archie sets both);
   - cold email;
   - **open lane, no Exa** (Archie, 2026-12-01).
   - The config is signed by one decision card (an `owner_approvals` row).
4. **Gate:**
   - the same flow runs through the compiler (the hand-built `sme_outreach` path stays as the fallback);
   - a dry-run smoke test of 50 touches through the **compiled** graph passes every guardrail;
   - then, on Archie's deployment and with his approval, the first 50 real sends.

## 2. Archie's additions (each with a test on the Phase 4 gate)

1. **One suppression function, from every surface.**
   - Every suppression write goes through `suppress()`. That covers the dashboard (a new route and
     button: none exists today), reply handling (`processInbox`), letters' `/stop` opt-out, Smartlead
     webhooks and the sweep. It writes our list (one `suppressions` table, read by both the v4 checks and the letters) and pulls
     any queued Smartlead lead **at once**.
   - The 5-minute sweep stays as a backstop only.
   - An architecture test refuses any other direct suppression write.
   - **Gate test:** a dashboard suppression of a queued lead pulls it with no sweep run.
2. **The sweep re-reads every campaign** from Smartlead on each run. If tracking is on or there's more
   than one step, that campaign is paused and one card opens.
3. **Complaints:**
   - Until real complaint data exists, hostile replies ("stop", "spam", "reported", abusive) count as
     **complaints for the breaker**, as well as opt-outs (they're suppressed too).
   - A cutover step: Google Postmaster Tools on each sending domain.
   - A **weekly card per sending domain** asks Archie for the Postmaster spam rate. A rate of 0.1% or more
     pauses that domain's inboxes. The safe default (no answer) is also "pause": rule 19, a default sends
     nothing.
4. **A real-Claude eval run is a hard precondition of the first live send.**
   - `pnpm eval:nodes --real` runs every eval set on the real model and writes `docs/gates/v4-real-evals.md`
     and `evals/real-model.json`: the model, the date, and each set's hash and result.
   - The Worker bundles that record and `evals/manifest.json` (the current hash of every eval set).
   - A live send is refused unless every node in the graph has a recorded pass **for the current eval set
     hash** (a changed set needs a re-run). Dry runs are unaffected.
5. **The inbox ↔ Smartlead account screen** (Controls → Inboxes), built before the live step. Archie can:
   - add our inboxes (domain, market, warm-up start);
   - see the Smartlead accounts (fetched server-side, ids and addresses only) and link each inbox to one;
   - see each inbox's effective daily limit (the lower of ours and Smartlead's).

   Every link is written to the audit log.

## 3. Design notes

- **The graph runtime runs core nodes through an injected runner.** Nodes live in `@ae/nodes`, which
  depends on `infra`, so `infra`'s graph runtime gets a `nodeRunner` from the service (agent-runner wires
  `NODE_IMPLS`). The interpreter is unchanged: a node ref is a `subgraph` node.
- **Opportunity #1's graph:**
  1. segment selection (deterministic, the Phase 1 universe filters plus "limited company matched to
     Companies House");
  2. `detect_signal`;
  3. `brief`;
  4. `write_message`;
  5. `verify`;
  6. approval (D1: every draft to Archie);
  7. `comply`;
  8. `send`;
  9. wait for a reply;
  10. `handle_reply`;
  11. `measure`.
- **The autonomy ceiling is `send_sample` (S2)**, and the graph starts at D1 (every draft approved).

## 4. Gate checks (`pnpm gate:v4 --phase 4`)

1. The config schema refuses each bad config. The compiler is deterministic (same config → same hash)
   and refuses an unsigned config for live work.
2. The lifecycle moves through stages on exit rules, kills on kill rules, runs `diagnose_failure` first,
   and writes assets on every exit. The expression grammar is never `eval`ed.
3. Opportunity #1 compiles. Its graph passes the existing compiler rules (lanes, no Exa, outreach
   checks), and the hand-built path still runs.
4. A 50-touch dry-run smoke test through the compiled graph passes every guardrail.
5. Additions 1–5, one or more tests each (above).
6. `pnpm check` is green, and every earlier gate test still passes.

## 5. What stays for Archie's live step (not this gate)

- Set both price arms and sign the opportunity #1 config (one card).
- Run `pnpm eval:nodes --real` with `ANTHROPIC_API_KEY` (costed beforehand; the report is committed).
- Smartlead: plan, inboxes linked on the new screen, keys, the Bypass hostname, the webhook.
- Google Postmaster Tools on each sending domain (cutover step).
- Branch protection with code-owner review on (reminder from the Phase 2 approval).
- Approve the first 50 real sends at S2's lower bound, each one approved (D1).
