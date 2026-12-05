---
title: v4 Phase 3 build report (core nodes, Batch API, evals, Smartlead)
date: 2026-12-02
status: gate 22/22 (docs/gates/v4-phase3.md). Stopped for Archie.
---

# v4 Phase 3: core nodes, Batch API, evals and Smartlead

**Gate: 22 of 22 checks pass** (`pnpm gate:v4 --phase 3`, report in `docs/gates/v4-phase3.md`).
Everything ran in the sandbox setup: fake model, fake email, a fake Smartlead, no keys, synthetic data.
Nothing was sent, spent or charged. Plan: `brain/build-reports/v4-phase3-plan.md`.

## What was built

| Area | What it does |
|---|---|
| **The core nodes** (`packages/nodes`, new) | Each node has a contract (inputs, outputs, cost, failure modes, eval set), and the compiler refuses a graph naming a node that isn't catalogued or has no eval set. The eleven: `detect_signal`, `resolve_entity`, `resolve_adjudicate`, `enrich`, `brief`, `verify`, `write_message`, `comply`, `send`, `handle_reply` and `measure`. |
| **No model in deterministic nodes** | `detect_signal`, `resolve_entity`, `comply`, `send` and `measure` are given no model by their type. A static test and a runtime test both check it. |
| **Batch API + prompt caching** | Non-urgent model work (brief, verify, write_message, enrich's extraction, resolve adjudication) is queued as one model job per node attempt. A scheduled job sends the queued jobs as one batch and collects the answers. Each attempt is one job, so it is never paid for twice. The system prompt is cached for an hour; untrusted content is never cached. Only `handle_reply` runs in real time. |
| **Code checks around every model answer** | - `brief` drops any sentence it can't trace to a fact.<br>- `verify` rejects any number or year that no allowed fact contains, even when the model missed the claim.<br>- `write_message` gets one retry, then records `copy_rules_failed`.<br>- `enrich` rejects a value whose evidence isn't in the fetched text.<br>- `handle_reply` decides opt-outs, bounces and auto-replies by rules; the model is used only when no rule matches. |
| **Exa stays paid_own_use** | `enrich` writes every claim in its source's lane, so an Exa fact is `paid_own_use` and the x402 caller never sees it. Work in the open lane can't use Exa, so opportunity #1 stays open-lane with no Exa (tested both through the compiler and through `enrich`). |
| **`send`** | The only node that acts on the outside world. It re-checks suppression at send time, respects a paused inbox, never sends the same touch twice (rule 17) and goes through `send_email` with every existing check. |
| **Smartlead (integrations I3)** | Smartlead is the last hop of `send_email`:<br>- one standing one-step campaign per inbox, with open and click tracking off, read back from Smartlead before first use;<br>- the engine picks the inbox, under the lower of our warm-up limit and Smartlead's;<br>- follow-ups are replies in the same thread.<br>Your two additions are built: a queued lead is pulled when a suppression lands, and tracking stays off. |
| **Smartlead webhooks** | Signed (5-minute window), and a repeated delivery is ignored.<br>- `EMAIL_SENT` → marks the lead sent<br>- `EMAIL_REPLY` → the existing inbox processing; an opt-out suppresses at once<br>- `EMAIL_BOUNCE` → suppression plus the inbox breaker<br>- `LEAD_UNSUBSCRIBED` → suppression, pull and block list |
| **Production backfill** | One card, "Run the backfill". It runs once, only after you approve, and running it twice changes nothing. Left to its deadline, it defaults to "not now". |
| **Evals** (`evals/<node>/`) | Ten synthetic sets: verify 100, handle_reply 150, resolve_entity 200 queries over 110 companies, brief and write_message 30 each, enrich 20, comply (a passing and a failing case for every rule), send 20, plus fixtures for detect_signal and measure. `pnpm eval:nodes` runs them, and CI runs them too. |

## Eval results (fake model)

| Node | Result |
|---|---|
| verify | catches 100% of planted false claims (threshold 98%); false-rejects 0% (≤ 5%) |
| handle_reply | opt-out recall 100% (must be 100%); accuracy 100%; the model is used on 53% |
| resolve_entity | auto-merge precision 1.00 (≥ 0.99); recall 1.00 |
| brief | every kept sentence traced; every planted untraceable sentence dropped |
| write_message | 100% pass the copy rules and the verifier |
| enrich | 20/20 right (lane by source; values outside their evidence rejected) |
| comply | every rule right, both ways (44 cases, UK and US) |
| send | no duplicate sends; dry run and live decide the same |
| detect_signal, measure | known answers exact; point-in-time holds |

Every node's cost per run on fakes is under its estimate (none near the 1.5× ceiling).

## What these numbers don't tell you

- **They test the code around the model, not the model.** The fake model is deterministic. The same
  cases run against Claude on your deployment, with `MODEL_LIVE=1`, as a costed cutover step; that run
  measures real accuracy and real cost.
- **The eval data is synthetic.** We have no real replies or hand-labelled company pairs yet. The
  phrasings were written alongside the rules, so the 100% opt-out recall is a floor test, not a field
  result. Real replies should be added to `evals/handle_reply` as they arrive.

## Found and fixed while building

- **Batch custom ids:** the Batch API takes only letters, digits, `_` and `-` (at most 64). Our run ids and
  node refs contain `:` and `@`, so ids are now hashed, and an invalid id is refused before submit.
- **Smartlead's account list returns SMTP and IMAP passwords.** The adapter drops everything but the id,
  address and daily limits.
- **Lead ids:** Smartlead returns them only when asked (`return_lead_ids`), and the pull needs them, so the
  adapter always asks.
- **The bounce breaker** first counted every bounce against the latest inbox. Each bounce now records its
  own inbox.

## Decisions I made (tell me if you'd rather differently)

- **Smartlead over REST, not its new MCP server.** Smartlead now has a hosted MCP server, but the send path
  is a handful of fixed endpoints and must not depend on a server's tool list.
- **The nodes live in their own package (`@ae/nodes`).** `guardrails` already depends on `infra` in its
  tests, so putting the nodes in `infra` would have created a loop.
- **The suppression sweep runs every 5 minutes as a safety net.** Opt-outs that arrive through Smartlead
  or a reply are pulled at once. A suppression made elsewhere (the dashboard, say) is caught by the next
  sweep, so a lead Smartlead schedules in that gap could still send. Smartlead's own block list closes
  most of that gap.

## Known gaps (also in `docs/known-biases.md`)

- **Smartlead sends no spam-complaint event**, so the complaint breaker sees only unsubscribes and opt-out
  replies.
- **The fake-model evals don't measure the model** (see above).

## Before Phase 4's live step (not needed for this gate)

1. A Smartlead plan with API access (**Pro or higher**; webhooks aren't on Base). The price wasn't
   readable from the build session.
2. Your inboxes added to Smartlead as email accounts, with warm-up on (cutover Stage 6). **Linking each
   of our inboxes to its Smartlead account id isn't built yet** (no screen for it): it's a Phase 4 task,
   before the live step.
3. `SMARTLEAD_API_KEY` and `SMARTLEAD_WEBHOOK_SECRET` saved in Controls → Keys.
4. A Bypass hostname for `/webhooks/*` (`docs/runbooks/deploy.md`), then a Smartlead webhook pointing at
   `/webhooks/smartlead`, with signing on and only `EMAIL_SENT`, `EMAIL_REPLY`, `EMAIL_BOUNCE` and
   `LEAD_UNSUBSCRIBED` ticked.
5. Approve the backfill card when it appears after the next deploy.

## Next (Phase 4, once you approve)

The opportunity compiler and opportunity #1 end to end (open lane, no Exa). Then the 50-touch dry-run
smoke test through the compiled graph, and, on your deployment with your approval, the first 50 real
sends.
