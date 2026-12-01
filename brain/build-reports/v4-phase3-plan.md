---
title: v4 Phase 3 plan (core nodes + Smartlead as the email adapters)
status: approved to build 2026-12-01 (Archie: "proceed to v4 Phase 3, with Smartlead built as its EmailSender and Inbox adapters"); gate pending
date: 2026-12-01
---

# v4 Phase 3: core nodes, Batch API, evals, and Smartlead

Phase 3 of `PLAN.md` §8, with integrations phase I3 (Smartlead) built inside it as the real
`EmailSender` and `Inbox` adapters (integrations decision 2). **Everything stays dry-run** (rule 9).
At the gate, `pnpm gate:v4 --phase 3` writes `docs/gates/v4-phase3.md`, and I stop for Archie.

## 0. Rules this phase adds (Archie, 2026-12-01)

1. **Exa-sourced facts are `paid_own_use` and can never reach an x402 response.**
   - Anything a node learns through `exa_search` or `exa_fetch` becomes a claim in the `paid_own_use`
     lane: facts take the most restrictive lane of their claims, so the fact is `paid_own_use` too.
   - The query layer already drops every non-open fact for the x402 and human-check callers, and throws
     if they ask for another lane. **So data meant for an x402 response must come from open sources**
     (Companies House, the Gazette, a company's own website fetched through the open `company_website`
     source, and the other open sources in `sources.json`).
   - `enrich@1` writes every claim with the lane of the source it came from, never a default. A test
     checks that an Exa-derived fact never appears in a company-check (x402) response.
2. **Opportunity #1 stays on the open lane, with no Exa.**
   - Its config (built in Phase 4) is `lane: "open"`. Exa's tools allow only `paid_own_use` and
     `licensed`, so an open-lane graph that names them is refused by the compiler's lane rule; this
     phase adds a test that proves it.
   - Exa can be used later only by an opportunity whose config is `paid_own_use` and which Archie signs.

## 1. Docs checked (2026-12-01, first-hand)

- **Smartlead** (api.smartlead.ai `llms.txt`, `openapi/core.json`, the webhook and rate-limit guides,
  and help-centre article 68):
  - Base URL `https://server.smartlead.ai/api/v1`. The key goes in an **`X-API-Key` header** (also
    `Authorization: Bearer` or `?api_key=`); we use the header so the key never sits in a URL.
  - **API access needs the Pro plan or higher; webhooks aren't on the Base plan.** The price wasn't
    readable from the build session (the pricing page redirects to a host outside the allowlist).
  - **There's no single-send endpoint.** Email goes out through a campaign: create it, give it a
    sequence, attach email accounts, add leads (`POST /campaigns/{id}/leads`, with `custom_fields`).
    A follow-up in the same thread is `POST /campaigns/{id}/reply-email-thread` (it needs the earlier
    email's `email_stats_id`, from the lead's message history).
  - Settings (`POST /campaigns/{id}/settings`): `track_settings` takes `DONT_TRACK_EMAIL_OPEN` and
    `DONT_TRACK_LINK_CLICK`; `GET /campaigns/{id}` returns `track_settings`, so they can be read back.
  - Per lead: `DELETE /campaigns/{id}/leads/{lead_id}` removes it, `POST …/pause` pauses it.
  - Global block list: `POST /leads/add-domain-block-list` takes **domains or full email addresses**.
  - Webhooks: events include `EMAIL_SENT`, `EMAIL_REPLY`, `EMAIL_BOUNCE`, `LEAD_UNSUBSCRIBED` (and open
    and click events, which we never subscribe to). Payloads are flat JSON with `event_type`. **There's no
    spam-complaint event**, so the complaint breaker can't be fed from Smartlead (known bias, §6).
  - Signing (help-centre article 470): Standard Webhooks, HMAC-SHA256 over `id.timestamp.body`, headers
    `webhook-id` / `webhook-timestamp` / `webhook-signature` (`v1,<base64>`), secret `whsec_<base64>`.
    Up to 8 retries over about 28 hours with the same `webhook-id`; a 400/413/422 stops retries.
  - Rate limit: 200 requests a minute per account (read `X-RateLimit-Limit`, don't hard-code it).
  - **Smartlead now has a first-party hosted MCP server** (`mcp.smartlead.ai/mcp`). We still use the REST
    API: the send path is a handful of fixed endpoints, the webhooks are REST anyway, and a send must not
    depend on a server's tool list. Recorded in the integrations plan §1.4.
- **Claude Message Batches** (the Claude API reference bundled with Claude Code, 2026-12-01):
  `client.messages.batches.create({ requests: [{ custom_id, params }] })`, then `.retrieve(id)` until
  `processing_status === "ended"`, then `.results(id)` (any order: key by `custom_id`). 50% off; most
  finish within an hour, all within 24 hours; prompt caching works inside batches (use the 1-hour TTL).
  **A batch request can't set `fallbacks`**, so the batch path leaves out the server-side refusal
  fallback that the real-time path uses, and treats a refusal as a recorded failure.

## 2. Design

### 2.1 Node contracts and the catalogue

- `packages/contracts/src/nodes.ts`: `NodeContract` (Zod).
  - `node_id@version`, typed `inputs` and `outputs`;
  - `uses_llm` (with `llm_reason`), `urgency` (`batch` | `realtime` | `none`);
  - `expected_cost_gbp`, `failure_modes` (each a named recorded failure), `eval_set`;
  - `external` (only `send@1`).
- `packages/graph/src/nodes.ts`: the catalogue of the ten nodes (`detect_signal`, `resolve_entity`,
  `enrich`, `brief`, `verify`, `write_message`, `comply`, `send`, `handle_reply`, `measure`), exported in
  the node library.
- **New compiler rule:** a subgraph ref that names a node must match a catalogued contract that has an
  eval set, or the graph is refused. Wiring nodes into opportunity graphs is Phase 4 (the opportunity
  compiler).

### 2.2 Implementations: `packages/infra/src/nodes/`

- One file per node, all sharing one signature: `run(input, deps) → { status: "done", output, cost } |
  { status: "failed", failure } | { status: "waiting", on }`. A failure is a recorded value, never a
  crash.
- **Deterministic nodes never get a model.** `detect_signal`, `resolve_entity` (outside adjudication),
  `comply`, `send` and `measure` take a `DeterministicDeps` type with no model port.
  - **Static test:** their files don't import the model port.
  - **Runtime test:** a throwing model is wired into the service, and each one runs without touching it.
  - `resolve_entity`'s ambiguous-merge adjudication is a separate node step, `resolve_adjudicate`, the
    only part of it that may hold a model.
- **Reuse, don't rewrite:**

| Node | Wraps |
|---|---|
| `detect_signal` | opportunity engine signals |
| `resolve_entity` | `resolveEntity` |
| `enrich` | the source registry and the website pipeline (`website_extract` v2, evidence-span rule) |
| `brief` | `buildBrief` as its deterministic core; the LLM only writes the prose, and code drops any sentence with no fact id |
| `verify` | `checkDraft` and the truthfulness rule |
| `comply` | `guardrails.checkSend` |
| `send` | the tool registry's `send_email` |
| `handle_reply` | `processInbox`'s rules, with the LLM only when no rule matched |
| `measure` | ledger queries |

- **`send@1`:**
  - the only node with an external effect, and it calls only `send_email` through the registry
    (operator role, rule 17);
  - **suppression is re-checked at send time**, inside `checkSend`;
  - it records the `touches` row and the audit row.

### 2.3 Batch API and prompt caching

- `ModelRequest` gains `urgency: "batch" | "realtime"` and `cache: "1h" | "5m" | null`. The system prompt
  and the template block get `cache_control` (1-hour TTL for batch work).
- A new port, `BatchModelPort`:
  - `submit(requests[]) → batch_id`, `poll(batch_id)`, `results(batch_id) → Map<custom_id, ModelResult>`;
  - real adapter: `client.messages.batches` (no `fallbacks` in a batch);
  - fake: completes immediately.
- **How a node waits for a batch:**
  - a batched call writes a `model_jobs` row (`custom_id` = run + node + attempt) and returns
    `waiting` on `event:model_batch`;
  - a scheduled job submits the pending rows as one batch, polls, writes the results, and resumes each
    run;
  - re-running the node with its result present is idempotent (same `custom_id`, rule 17's spirit: a
    model call is never paid twice for one node attempt).
- **Real-time** stays for `handle_reply` (a reply can be urgent).
- **Gate test, on the adapter's request shape:** every non-urgent node's request goes to `batches.create`
  with `cache_control` on the system block. Real-time requests don't.
- The cost meter prices batch tokens at 50%, and cache reads and writes at their `models.json` rates.

### 2.4 Eval sets: `evals/<node>/`

- `cases.json` plus a runner (`pnpm eval:nodes [--node N]`) that runs every node in the **sandbox**:
  - fake ports and a fake model;
  - no keys, every external tool dry;
  - synthetic rows.
- Thresholds from `PLAN.md` §3:

| Node | Threshold |
|---|---|
| `verify` | catches ≥ 98% of planted false claims, false-rejects ≤ 5% |
| `handle_reply` | opt-out recall 100% |
| `resolve_entity` | auto-merge precision ≥ 0.99 |
| `comply` | every rule has a passing and a failing case |
| `brief` | every sentence traced to a fact |
| `send` | dry-run equivalence and idempotency |
| `detect_signal` | known answers plus a point-in-time case |

- **What a fake-model eval proves, and what it doesn't:**
  - It proves every deterministic guard around the model: sentence dropping, value-in-fact matching,
    rule-first reply classification, and failure recording.
  - It does not prove the model's own quality. The same cases run against the real model on Archie's
    deployment with `MODEL_LIVE=1`, costed in advance, as a cutover step. The report says so.
- Case counts start at the sizes in §3 where the fixtures exist. Where real-shaped data doesn't exist
  yet (150 real replies, 200 hand-labelled resolve pairs per market), the set is seeded with labelled
  synthetic cases marked `synthetic: true`, and the gap is listed.

### 2.5 Smartlead adapters (integrations I3)

Everything below sits under the existing checks. Smartlead is only the last hop.

- **`SmartleadClient`** (`packages/ports/src/smartlead.ts`):
  - REST with the `X-API-Key` header, a timeout and a size cap;
  - it backs off on 429, honouring `X-RateLimit-*`;
  - it never logs the key.
  - A fake records every call, and **dry-run never constructs the real client**.
- **`SmartleadEmailSender`** implements `EmailSender`:
  - **First touch:** the lead goes into its inbox's standing **one-step campaign**, so our `pickInbox`
    chooses the inbox, not Smartlead's rotation. The subject and body travel as the lead's
    `custom_fields`, and the sequence is `{{subject}}` / `{{body}}`.
  - **Follow-up:** `reply-email-thread`, each one a separate `send_email` call that passed every check.
  - The adapter records `provider_leads` (campaign, lead id, recipient hash, status) before reporting
    the touch sent.
- **Campaign set-up per inbox** is a recorded external effect:
  - one step only;
  - `track_settings = [DONT_TRACK_EMAIL_OPEN, DONT_TRACK_LINK_CLICK]`;
  - plain text;
  - stop on reply;
  - our unsubscribe text.

  It's read back (`GET /campaigns/{id}`) before first use, and refused unless one step and both
  tracking flags are confirmed.
- **Config check:** `smartlead.json` (CODEOWNERS) declares the campaign template. A template with more
  than one step, or without both `DONT_TRACK_*` flags, fails to load.
- **Queued-lead pull (Archie's addition 1):**
  - every suppression or opt-out write calls `pullQueuedLeads` straight away;
  - it finds every `provider_leads` row still `queued` that the suppression covers (address, domain,
    entity or business scope), deletes each lead in Smartlead, and pauses it if the delete fails;
  - each pull is a recorded effect;
  - if both the delete and the pause fail, the inbox's campaign is paused (`POST /campaigns/{id}/status`)
    and one card opens, with "stay paused" as the safe default;
  - a lead removed in time ends `withdrawn`, never `sent`.
- **Webhooks:** `POST /webhooks/smartlead` on the public route.
  - The Standard Webhooks signature is checked on the raw body, with a 5-minute timestamp window.
  - It's idempotent on `webhook-id` (`webhook_events`), and an unknown event type gets a 2xx and is
    ignored.
  - Event routing:

| Event | What happens |
|---|---|
| `EMAIL_SENT` | marks the `provider_leads` row sent and stores the `email_stats_id` for follow-ups |
| `EMAIL_REPLY` | goes into the existing inbox processing (stops follow-ups; opt-out words suppress) |
| `EMAIL_BOUNCE` | a breaker event, and suppression for a hard bounce |
| `LEAD_UNSUBSCRIBED` | suppression |

- **`SmartleadInbox`** implements `Inbox.poll(since)` over stored `EMAIL_REPLY` events, so
  `processInbox` runs unchanged.
- **Suppression sync:** each new suppression is also pushed to Smartlead's block list. It's an operator
  tool and a recorded effect. Our list stays the source of truth.
- **Inbox limits:** the effective daily limit = min(`inboxDailyLimit`, the Smartlead account's daily
  limit).
- **Warm-up** is Smartlead's (integrations decision 3). The engine reads warm-up stats only for the
  Inbox panel.

### 2.6 The production backfill (decided 2026-11-30)

- A one-off, idempotent `v4_backfill` job on the Worker, started from a decision card Archie approves
  (rule 18).
- It runs the same code as the pre-deploy rehearsal (`rehearse:prod`).
- Its safe default is "don't run".

### 2.7 Migrations and placement

- core `0036_v4_phase3.sql`:
  - `model_jobs` (custom_id PK, run/node/attempt, request hash, status, batch_id, result, cost);
  - `provider_leads`;
  - `webhook_events`;
  - `inboxes.provider_account_id`, `inboxes.provider_campaign_id`, `inboxes.provider_daily_limit`.
- Placement entries for each, plus down migrations.

## 3. Gate checks (`pnpm gate:v4 --phase 3`)

1. Every node has a contract and an eval set; a graph naming an unknown or eval-less node is refused.
2. Each node passes its eval in the sandbox (thresholds in §2.4), with a per-node line in the report.
3. Per-node cost on fakes is within 1.5× of its `expected_cost_gbp`.
4. Deterministic nodes can't reach the model port (static test and runtime test).
5. Every non-urgent LLM call goes through the Batch API with prompt caching (request-shape test); a
   batched result is never paid for twice.
6. `send` idempotency: the same touch is never sent twice (rule 17), and suppression is re-checked at
   send time.
7. Exa facts are `paid_own_use` and never reach an x402 response; an open-lane graph that names an Exa
   tool is refused.
8. Smartlead (I3):
   - a lead queued and then suppressed never sends (likewise an opt-out);
   - a failed pull pauses the campaign and opens one card;
   - a campaign with open or click tracking on is refused (config, and read-back);
   - a webhook replay is ignored, and a forged or stale one is refused;
   - the bounce breaker trips on a synthetic spike;
   - a two-step sequence is refused;
   - dry-run never touches the network;
   - the effective inbox limit is the lower of the two.
9. A dry-run smoke test of 50 touches through comply → send → webhook → handle_reply passes every
   guardrail.
10. The backfill job runs only after a recorded approval, and running it twice changes nothing.
11. `pnpm check` is green; every earlier gate test still passes.

## 4. Not in Phase 3

- the opportunity compiler and opportunity #1 end to end (Phase 4);
- real sends, real model eval runs and real Smartlead calls (all on Archie's deployment, at cutover);
- the complaint feed from Smartlead (there's no such event: §6);
- Apify (no Actor approved).

## 5. What Archie needs before Phase 4's live step (not before this gate)

- A Smartlead plan with API access (Pro or higher), the inboxes added as email accounts with warm-up on
  (cutover Stage 6 item, already listed).
- `SMARTLEAD_API_KEY` and `SMARTLEAD_WEBHOOK_SECRET` in Controls → Keys.
- A Bypass hostname for `/webhooks/*` (runbook `deploy.md`), then a Smartlead webhook pointing at it, with
  signing on and only the four events above ticked.

## 6. Known gaps

- **No complaint signal from Smartlead.** Spam complaints reach the engine only through
  `LEAD_UNSUBSCRIBED` and the opt-out words in replies, so the complaint-rate breaker sees fewer events
  than are real. To be recorded in `docs/known-biases.md`. The fix is a feedback-loop or DMARC report
  reader later, if it matters.
- **Fake-model evals don't measure model quality** (§2.4); the real run is a cutover step.
