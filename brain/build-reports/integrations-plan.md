---
title: Integrations plan (Exa, Apify, Smartlead, GitHub, Coinbase x402 buyer)
status: approved 2026-12-01 (all six decisions as recommended, plus §8); I1 approved (gate 12/12); I2 (Exa only) built with Archie's two fixes, gate 13/13 (docs/gates/integrations-I2.md), stopped for Archie
date: 2026-12-01
phases: [I0, I1, I2, I3, I4, I5]
---

# Integrations plan: Exa, Apify, Smartlead, GitHub, Coinbase

**Phase I0: audit and plan.** Approved by Archie on 2026-12-01: all six decisions as recommended, plus
the four additions in §8. I1 is next.

## 0. The short version

- All five services plug in **behind the existing tool registry** (`packages/infra/src/tools.ts`). No
  agent, playbook or graph node can reach any of them another way. Each allowed tool is listed by hand in
  a new config file with our own description, lane, roles, cost and keys. Nothing is picked up
  automatically from a server's own tool list.
- The audit found **four gaps in the registry** that these services would fall through (§2.2). Each gets
  fixed, with a test, before the first service that needs the fix. `tools.ts` is on the CODEOWNERS
  list, so those changes need your review anyway.
- **Two of the brief's ideas need to change after checking the docs:**
  1. **No Google Maps scrapers on Apify.** Scraping Google Maps breaks Google's terms. It would also get
     round your rule that Google Places data is kept as the place ID only (`sources.json`,
     `google_places_us`). I recommend only business-listing Actors whose terms we've checked, and the
     official Places API for Google data (already planned for v4 Phase 6). See decision 1.
  2. **Smartlead overlaps with v4 Phase 3**, which already plans the "real `EmailSender` + inbound
     adapters". I recommend that Smartlead *is* that adapter, built as part of Phase 3 and not as a separate
     track. It also costs more than the £12/month email line in `PLAN.md` §10. See decisions 2 and 6.
- **Docs.** The docs hosts for Exa, Apify, Smartlead and Coinbase were added to the build environment's
  allowlist on 2026-12-01 (Archie approved). The Exa, Apify, CDP buyer and Smartlead signing pages have
  since been read first-hand and §1 updated. **Each phase re-reads its service's docs first-hand before
  building** and updates §1 wherever they've changed (CLAUDE.md rule 2).

## 1. Docs checked (2026-12-01)

Source key: **[direct]** = I read the page or source code myself. **[search]** = a search engine's
summary of the official page only. **[unconfirmed]** = not found yet; confirmed first-hand at the start of
its phase.

### 1.1 Cloudflare: how a Worker talks to an MCP server

- `addMcpServer()` lives on the Agents SDK `Agent` class, which is a Durable Object. It stores servers in
  the object's SQLite, reconnects on start, and makes **all** of a server's tools available
  automatically. [direct: developers.cloudflare.com/agents/model-context-protocol/apis/client-api,
  /agents/runtime/capabilities/mcp-client-manager, read via Cloudflare docs search 2026-11-30]
- The Agents SDK client itself is built on **`@modelcontextprotocol/client` (v2.3.1)**. It handles both the
  new stateless MCP spec (2026-07-28) and older servers that need the `initialize` handshake. [direct, same
  pages; changelog 2026-07-27]
- **Choice: call `@modelcontextprotocol/client` directly from our existing tool handlers, with no Agent and
  no Durable Object.** Why:
  - It runs inside the code we already have (queue consumers, Workflows, the Node runner) with no new
    binding, class or migration.
  - `addMcpServer` exposes every tool a server offers. We want the opposite: one call to one named tool,
    and nothing else.
  - Our calls are one-shot (connect, call one tool, close). We don't need a stored connection.
  - It keeps one client for every MCP server, so schema pinning (§3.3) sits in one place.
- `nodejs_compat` is already on (`apps/api/wrangler.jsonc`, for the x402 middleware). The I1 gate includes
  a Worker build with the client bundled.

### 1.2 Exa (re-read first-hand 2026-12-01)

- Hosted MCP at `https://mcp.exa.ai/mcp`, key in the `x-api-key` header (we use the header, so the key
  never sits in a URL that might be logged). [direct: exa.ai/docs/reference/exa-mcp.md]
- **The current tools are `web_search_exa` (search, with page content), `web_fetch_exa` (read known URLs),
  `web_search_advanced_exa` (opt-in filters) and `agent_run`.** There's no separate company-research tool
  any more. An explicit `?tools=` list **replaces** the defaults. [direct]
- **`agent_run` is on by default for any connection with a key**, and it can buy email ($0.02) and phone
  ($0.07) contact enrichment, which is personal data. **Our pinned list never includes it**, and a config
  test refuses it. [direct: exa-mcp.md and pricing.md]
- Price: `/search` (auto/fast) **$7 per 1,000 requests**, Lite and Instant $4 per 1,000, contents
  **$1 per 1,000 pages** per content type. The Starter plan gives $10 of free credit a month.
  [direct: exa.ai/docs/reference/pricing.md]
- Exa also takes x402 payments. Not used: a normal key is simpler.
- **Re-read at the start of I2 (2026-12-01), from Exa's own MCP server source** (exa-labs/exa-mcp-server
  `src/tools/webSearch.ts`, `webFetch.ts`, read first-hand):
  - both tools answer in **text**, not JSON: per result `Title:`, `URL:`, `Published:`, `Author:`, then
    `Highlights:` (or `Text:`), results separated by `---`. A small parser reads it (§4 I2);
  - `web_search_exa` takes `query` and `numResults` (default 10); `web_fetch_exa` takes `urls` and
    `maxCharacters` (default 3,000);
  - **a query containing `category:people` searches LinkedIn profiles** (personal data). Refused in
    code, with `category:personal site`;
  - `Author` is a person's name: never read.

### 1.3 Apify (re-read first-hand 2026-12-01)

- Hosted MCP at `https://mcp.apify.com`, `Authorization: Bearer <APIFY_TOKEN>` (or OAuth, which we don't
  use). `?tools=` **replaces** the defaults; naming an Actor (`?tools=apify/google-search-scraper`)
  makes that Actor one tool. Running an Actor always needs a token. [direct: docs.apify.com/platform/integrations/mcp.md]
- **The per-run cap is confirmed:** `call-actor` takes `maxTotalChargeUsd`, `maxItems`, `memory` and
  `timeout` in `callOptions`. It returns the run status and dataset id, not the results; results come from
  `get-dataset-items` (which can filter fields). [direct]
- Loading `call-actor` or any Actor tool **also loads** `get-actor-run`, `get-dataset-items`,
  `get-key-value-store-record` and `abort-actor-run`. That's harmless for us: our client only ever calls
  the tool names in our config. `call-actor` can name any Actor, so **the Actor name is set by our code
  from config, never from the caller's arguments.** [direct]
- Output schemas: an Actor that declares dataset `fields` exposes them (`fetch-actor-details` with
  `outputSchema: true`). An Actor without declared fields has no schema; we don't allow those. [direct]
- **[unconfirmed until an Actor is proposed]** each Actor's terms and pricing; checked and dated in
  `sources.json` before it's allowlisted.

### 1.4 Smartlead

- **Update, read first-hand 2026-12-01:** Smartlead now has a first-party hosted MCP server
  (`mcp.smartlead.ai/mcp`). We still use the **REST API**: the send path is a handful of fixed endpoints,
  webhooks are REST anyway, and a send must not depend on a server's tool list. Full I3 findings are in
  `brain/build-reports/v4-phase3-plan.md` §1.
- Webhooks are **signed**: Standard Webhooks scheme, HMAC-SHA256, headers `webhook-id`,
  `webhook-timestamp` and `webhook-signature`, and a `whsec_…` secret. You turn signing on per webhook
  (Settings → Webhooks, or `POST /api/v1/webhook/{id}/signing-secret`). The signature covers the raw body.
  Failed deliveries are retried up to 8 times over about 28 hours, so **replays are normal** and must be
  ignored by `webhook-id`. A JWT option exists too; only one can be on per webhook. **Confirmed
  first-hand 2026-12-01:** the secret is `whsec_` plus base64 (24–64 bytes), the signature header looks like
  `v1,<base64>`, `webhook-id` stays the same across retries, and 400/413/422 replies stop retries.
  [direct: helpcenter.smartlead.ai article 470]
- **[unconfirmed]**: the exact event names (reply, bounce, unsubscribe), payload fields, whether one
  email can be sent without a campaign, the "reply in thread" endpoint, the email-account and warm-up
  endpoints, the global block list endpoint, rate limits, and **which plan includes API access and its
  price**. These come first in I3.

### 1.5 GitHub remote MCP

- `https://api.githubcopilot.com/mcp/`. Limit it with the `X-MCP-Toolsets` header or `/x/{toolset}` URL,
  **pin exact tools with `X-MCP-Tools`**, read-only with `X-MCP-Readonly: true` or `/readonly`. Headers
  win over URL paths. A bad tool name makes the request fail with 400 (fails closed). "Lockdown mode" is
  a best-effort content filter, **not a security boundary**. [direct:
  github/github-mcp-server docs/server-configuration.md, read 2026-12-01]
- The tools we need exist under these names: `get_file_contents`, `search_code`, `create_branch`,
  `push_files` (one commit, many files), `create_pull_request`. [direct: github-mcp-server README]
- Fine-grained PAT, one repository: **Contents: read/write, Pull requests: read/write, Metadata: read**
  (GitHub adds Metadata automatically). **No Workflows permission**: without it, GitHub itself rejects any
  push that changes `.github/workflows/`, a second lock behind our own path check. [GitHub's
  fine-grained PAT rules; the permission list is re-checked on github.com before you create the token]

### 1.6 Coinbase CDP: the x402 buyer

Read from the SDK's own type definitions (`@coinbase/cdp-sdk@1.62.0`, the latest on npm, downloaded 2026-12-01). [direct]

- `CdpX402Client` exists (`@coinbase/cdp-sdk/x402`). It reads `CDP_API_KEY_ID`, `CDP_API_KEY_SECRET` and
  `CDP_WALLET_SECRET` (or takes them as arguments, which is what we'll do), and uses a CDP Server Wallet
  account by name.
- **Spend controls are built in:** `maxAmountPerPayment`, `maxCumulativeSpend` plus a time window
  (rolling limit), `allowedNetworks`, `allowedAssets` and `allowedPayees`. Spend is reserved before
  paying, then confirmed or rolled back.
- **Three traps the plan handles:**
  1. **No cap unless you set one.** Unlike the upstream x402 client ($1 default), `CdpX402Client` applies
     no cap if `spendControls` is left out. We always set it, and a test fails if it's missing.
  2. **The spend tracker lives in memory by default.** In a Worker that resets whenever the isolate
     restarts, so the rolling limit would quietly reset too. The SDK takes a pluggable `SpendStore`: we
     back it with our database, and `BudgetObject` stays the hard cap in front of it.
  3. **Several payment schemes are on by default**, including `upto` (authorises a maximum, then the
     seller settles any amount up to it) and `auth-capture`. We turn on **`exact` only**, so what we
     reserve is exactly what's paid.
- Base Sepolia (testnet) is `eip155:84532`, Base mainnet is `eip155:8453`. The SDK's network list includes both.
- Peer dependencies `@x402/core` and `@x402/evm` `^2.29`: compatible with the `2.30.0` we already pin.
- **Workers compatibility: [unconfirmed].** It depends on `axios`, `jose`, `viem` and `@solana/kit`. Only
  the *server* side imports `node:` modules; the client side doesn't. I5 starts with a build spike (bundle
  it into the Worker and run one testnet payment in local `workerd`). **Fallback if it fails:** the
  plain x402 client from `@x402/core` (already in the repo) plus the SDK's exported `applySpendControls`,
  with a CDP account signer (`registerExactEvmScheme(client, { signer: fromCdpEvmAccount(account) })`,
  shown in the CDP docs). That's the same controls with fewer dependencies. [direct:
  docs.cdp.coinbase.com/x402/buyer/client-configuration.md, which also confirms that `CdpX402Client`
  registers `exact`, `upto` and `auth-capture` by default] Last resort: a tiny
  separate payer Worker, with only that one job, behind a service binding.

## 2. Audit findings

### 2.1 What's already there and is reused unchanged

| Piece | Where | Used for |
|---|---|---|
| Registry checks: step allowlist, role, lane, licensed/paid_own_use refusals, rate limit, kill-switch dry run, keys on live calls only + scrubbing, recorded effects (rule 17), one cost event per call | `packages/infra/src/tools.ts` | every tool below |
| Contract refusals (external ⇒ operator only; no external/customer tools on `licensed`; no customer tools on `paid_own_use`) | `ToolRegistration`, `packages/contracts/src/infra.ts` | unchanged |
| Key catalogue, Secrets Store, failing key pauses only its playbooks | `packages/config/src/keys.json`, `packages/infra/src/keys.ts` | new keys (§3.4) |
| Source registry: lazy connect, `source_fetches` cache within freshness, response-shape drift → `schema_drift` | `packages/verification/src/sources/registry.ts` | Exa / Apify / GitHub reads |
| Send path: `checkSend`, `contactBlock`, sender identity, placeholders | `packages/infra/src/outreach.ts` | Smartlead is only the last hop |
| `comply`, suppression, `inboxDailyLimit`, `pickInbox`, breakers, audit | `packages/guardrails` | unchanged |
| Hard budgets (reserve → settle → release) | `packages/infra/src/budget.ts`, `BudgetObject` | Apify max charge, x402 payments |
| Payments ledger (`rail = 'x402'`) | core migration `0005` | x402 buyer rows |
| Node library export | `packages/graph/src/registry-export.ts` (reads `registry.list()`) | new tools appear automatically |
| Public routes (`/webhooks/*`, `/x402/*`) run in the Worker; Bypass hostname runbook | `wrangler.jsonc`, `docs/runbooks/deploy.md` | Smartlead webhooks |
| Deploys are manual only (`workflow_dispatch`) | `.github/workflows/deploy.yml` | an agent PR can never deploy |

### 2.2 Gaps the new services would fall through (fixed before they're used)

1. **Paid read tools aren't covered by the kill switch.** The registry only dry-runs `external` tools.
   Exa and Apify are researcher tools (`external: false`) but **they spend money**, and rule 9 counts a
   spend as an external action. → Add an optional `spends: boolean` to `ToolRegistration`. A spending tool
   runs in dry-run under the kill switch and in the sandbox (fixtures or cache only, no key, £0), but
   isn't limited to the operator role. Test: with the switch on, an Exa call never reaches the network.
2. **Fixed price per call only.** `cost_gbp_per_call` is one number. Apify runs and x402 payments vary.
   → Add an optional `max_cost_gbp` per call. The registry **reserves** that on `BudgetObject` before the
   handler runs, the handler reports the real cost, and the registry **settles** (or releases on error).
   The cost event records the real amount.
3. **A replayed external result comes back marked trusted.** When rule 17 returns an earlier effect's
   result, the registry sets `untrusted: false` whatever the first call said. That doesn't matter for
   today's tools, but an x402 response body or a GitHub API result is untrusted. → Store the flag with the
   effect and return it on replay.
4. **Rate limits are per Worker instance.** The `recent` map lives in memory, so two isolates each get
   the full limit. That's fine as a courtesy limit. **Money is capped by `BudgetObject`**, which is
   strongly consistent, never by the rate limit. I'll write that down in `known-biases.md` and change
   nothing else.

All four touch CODEOWNERS files (`tools.ts`, contracts), so they need your review. That's expected.

### 2.3 Status check

- v4 Phase 2 was **approved on 2026-11-30**, so v4 Phase 3 (core nodes) is next. Milestone B (brain PRs,
  earned autonomy) is still **frozen**. x402 is out of scope except Phase 7 internal routing. Nothing in
  this plan unfreezes anything: GitHub writes and the x402 buyer stay behind flags that are off.

## 3. Design

### 3.1 One port: `McpToolClient` (`packages/ports/src/mcp.ts`)

```ts
interface McpToolClient {
  /** Call ONE named tool on ONE server. Never lists or exposes other tools. */
  call(req: { server: string; url: string; headers: Record<string,string>;
              tool: string; args: unknown; timeout_ms: number; max_bytes: number })
    : Promise<{ result: unknown; untrusted: true }>;
  /** The live input schema of ONE tool (for pinning). */
  toolSchema(req: { server: string; url: string; headers: Record<string,string>; tool: string })
    : Promise<unknown | null>;
}
```

- **Fake:** recorded fixtures (JSON files under `packages/ports/fixtures/mcp/`). Every test and every dry
  run uses it.
- **Real:** `@modelcontextprotocol/client` 2.3.1 over streamable HTTP, connect → call → close. Timeout
  (default 20s), response-size cap (default 512 KB; bigger is refused, not cut short), and every result
  `untrusted: true`.
- A `RestToolClient` with the same shape for Smartlead and, if needed, the Apify run endpoint. The
  registry handler doesn't care which one it is.

### 3.2 Config: `packages/config/src/integrations.json` (Zod-validated)

```jsonc
{
  "servers": [{
    "server": "exa", "transport": "mcp", "url": "https://mcp.exa.ai/mcp",
    "auth": { "header": "x-api-key", "key": "EXA_API_KEY" },
    "source_id": "exa",
    "tools": [{
      "remote_tool": "web_search_exa",          // the server's name
      "name": "exa_search",                      // OUR registry name
      "description": "Search the web for news and pages about a business or market.",
      "allowed_lanes": ["paid_own_use"], "allowed_roles": ["researcher"],
      "external": false, "spends": true,
      "rate_limit_per_min": 30,
      "cost_gbp_per_call": 0.0055,               // $7/1k × 0.79
      "schema_sha256": null                      // set by the pinning run (§3.3)
    }]
  }]
}
```

- The URL's `?tools=` / `X-MCP-Tools` is **built from this list**, so the server itself only offers what
  we allow (belt and braces).
- `registerIntegrationTools(registry, deps)` registers each entry through the normal `ToolRegistration`
  contract, so every existing refusal applies.
- Zod checks: registry names unique, every `key` is in `keys.json`, every `source_id` is in
  `sources.json`, `spends: true` needs a price, a variable-cost tool needs `max_cost_gbp`, and
  `allowed_lanes` must not be wider than the source's lane.
- The file is added to **CODEOWNERS and the rule-14 architecture test** (agents can't change what tools
  exist or what they're allowed to do).

### 3.3 Schema pinning (defends against tool poisoning and silent changes)

- Each allowed tool stores a SHA-256 of its input schema in canonical JSON.
- Before a live call, the handler fetches that one tool's schema (cached for 10 minutes per isolate). If
  the hash differs, it **refuses the call**, sets the source's health to `schema_drift` (same as source
  drift today), and opens **one** Needs-you decision ("Exa changed `web_search_exa`; check and re-pin").
  The safe default is "stay paused".
- **Pinning run:** `pnpm integrations:pin <server>` reads the live schemas with your keys, on your
  machine, and writes the hashes into `integrations.json`. You review that diff in a PR, so the first pin
  is a reviewed change, never trust-on-first-use inside the engine. A tool with `schema_sha256: null`
  can only run dry.
- The response *shape* still goes through the source registry's existing drift check.

### 3.4 Keys (`keys.json`, names only)

| Key | Host | Playbooks / tools that depend on it |
|---|---|---|
| `EXA_API_KEY` | mcp.exa.ai | research tools `exa_*` |
| `APIFY_TOKEN` | mcp.apify.com / api.apify.com | `apify_run_<actor>` |
| `SMARTLEAD_API_KEY` (alias `EMAIL_API_KEY`) | server.smartlead.ai [host unconfirmed] | `send_email` + the six playbooks listed on `EMAIL_API_KEY` today |
| `SMARTLEAD_WEBHOOK_SECRET` | (incoming) | `/webhooks/smartlead` |
| `GITHUB_AGENT_PAT` | api.githubcopilot.com | `gh_read_file`, `gh_search_code`, `gh_open_pr` |
| `CDP_API_KEY_ID`, `CDP_API_KEY_SECRET`, `CDP_WALLET_SECRET` | api.cdp.coinbase.com | `x402_pay_fetch` |

The `EMAIL_API_KEY` alias uses the existing alias mechanism (as `ANTHROPIC_API_KEY` does), so nothing
breaks. `SMARTLEAD_WEBHOOK_SECRET` is new; the brief didn't list it, but Smartlead's signing needs it.

### 3.5 Sources (`sources.json`)

- `exa`: kind `vendor`, tier 3 (pages are the companies' own words, found by a vendor), lane
  `paid_own_use`, `cost_model: per_call`, freshness 168 h, `connected_by_default: false`.
- One source **per allowed Apify Actor** (`apify_<actor>`), with its own terms URL and date.
- `github_repo`: kind `api`, lane `open` (our own repo), free, never cached for writes.

## 4. Phases, files, tests and gates

Every gate: `pnpm gate:integrations --phase N` → `docs/gates/integrations-IN.md`, `pnpm check` green,
commit, push, **stop for you**.

### I1: MCP port, config, keys, sources, registry fixes (no network)

**Files:**
- `packages/ports/src/mcp.ts`, `mcp-real.ts`, `rest.ts`, fixtures
- `packages/config/src/integrations.json` + loader in `index.ts`
- `keys.json`, `sources.json`
- `packages/contracts/src/infra.ts` (`spends`, `max_cost_gbp`)
- `packages/infra/src/tools.ts` (the §2.2 fixes)
- `packages/infra/src/integrations.ts` (`registerIntegrationTools`, pin check)
- `scripts/integrations-pin.ts`
- `.github/CODEOWNERS`, `tests/architecture.test.ts`

**Migrations:** core `0035_effect_untrusted.sql` (an `untrusted` column on `external_effects`). No other table.

**Gate checks:**
1. An unlisted remote tool is refused (and isn't in the URL's tool list).
2. A schema change is refused, the source goes `schema_drift`, and one decision opens.
3. A tool with no pin runs dry only.
4. Every result is `untrusted: true`, also on effect replay.
5. A key value never appears in a log, call record, effect or cost event (scrub test with a planted key).
6. Effects and cost events are written for live (fake) calls.
7. Dry run and sandbox: zero network calls (the fake network throws if touched), including `spends` tools.
8. A variable-cost tool reserves `max_cost_gbp` before the call, settles the real cost, and releases on error.
9. A config with a key not in `keys.json`, or a lane wider than its source, fails to load.
10. The Worker build bundles the MCP client.

### I2: Exa and Apify as research tools

- Tools: `exa_search` (`web_search_exa`), `exa_fetch` (`web_fetch_exa`), and
  `apify_run_<actor>` per approved Actor.
- **Researcher role only, `external: false`, `spends: true`, lane `paid_own_use`.**
- Every call goes through `SourceRegistry.fetch`. The same request inside the freshness window costs £0.
- **Apify:**
  - Only allowlisted Actors.
  - Every run passes a maximum charge and item limit. The registry reserves the max first.
  - **Business listings only, no people or profile scrapers.**
  - A per-Actor **field allowlist**: anything not on it (emails of people, names, reviews, reviewer
    profiles, phone numbers of individuals) is dropped *before* storage or caching. A test plants
    personal fields in a fixture and checks they never reach `source_fetches`.
- Wired into the node library automatically (`registry.list()`), with our descriptions only.
- **Gate checks:**
  1. Recorded-fixture tests per tool.
  2. Cache hit at £0.
  3. Budget reserved before an Apify run.
  4. A `paid_own_use` Exa result refused on the x402 response path and in a customer report.
  5. Personal fields dropped.
  6. Per-call cost on fakes within 1.5× of the estimate.

**As built (2026-12-01), Exa only:**
- **Archie's fix 1:** `send_email` (and so the graph's send step, which uses its registration) accepts
  `paid_own_use`, so research done with Exa can lead to our own sends. Customer tools stay open-only,
  and the x402 and human-check callers still refuse paid data.
- **Archie's fix 2:** a variable-cost tool is effect-recorded like an external one (rule 17), so a crash
  after an Apify run never runs or pays for it again. Its cap goes to Apify as Apify's own
  `maxTotalChargeUsd` (GBP→USD at `models.json` `usd_to_gbp`, rounded down to the cent), via a config
  field (`max_charge_arg`) the caller can't set.
- **Argument limits in config** (`args`): anything undeclared is refused.
  - `exa_search`: `query` (≤ 300 characters; no `category:people` or `category:personal site`) and
    `numResults` (1–10, so the price per call stays fixed).
  - `exa_fetch`: one https URL; no LinkedIn profiles, Facebook, Instagram or X.
- **Response parsers** (`packages/infra/src/integration-parsers.ts`): typed JSON before anything is
  cached, authors dropped. A response the parser can't read pauses the source (format drift, one
  decision), and the call is still costed.
- **Found while building, fixed with tests:**
  - **The key could reach the cache:** a server echoing our key back would have had it cached in
    `source_fetches` before the registry scrubbed it. The handler now scrubs before caching.
  - **False drift:** the source registry keeps one response-shape fingerprint per source. Exa's two tools
    share a source and their shapes differ (and an empty result looks different from a full one), so
    the first fetch after a search would have paused Exa. Parsed tools now give a fixed fingerprint per
    server; the strict parser is their drift check.
  - **Failed paid calls weren't costed:** a spending tool that fails after it may have reached the
    provider now records its price (or its maximum), never £0.

### I3: Smartlead as the email provider (inside v4 Phase 3, decision 2 approved)

- Starts by confirming §1.4's open items. **If the docs contradict the design below, I stop and tell you
  before building.**
- **Sending model (the engine owns every touch):**
  - **First touch:** one standing **1-step campaign per inbox** (so *our* `pickInbox` chooses the inbox,
    not Smartlead's rotation). Each first touch adds one lead to that inbox's campaign, with subject and
    body as the lead's custom fields.
  - **Follow-ups:** sent with Smartlead's reply-in-thread endpoint, each one a separate `send_email`
    call that passed `checkSend`.
  - **No multi-step sequences anywhere.** A config check refuses any campaign with more than one step.
  - If the API can send a single email directly, that's simpler and I'll use it.
- **Limits:** each inbox's daily limit = the lower of `inboxDailyLimit` (ours) and the account's limit
  in Smartlead.
- **Webhooks:** `POST /webhooks/smartlead`.
  - Standard Webhooks signature check on the raw body, with a 5-minute timestamp window.
  - Idempotent on `webhook-id` (a new small table).
  - Fed into the existing inbox processing: a reply stops follow-ups, an opt-out suppresses, and bounces
    and complaints become breaker events.
- **Suppression sync:** each new suppression is also pushed to Smartlead's global block list (an
  `external` operator tool, recorded as an effect). Our list stays the source of truth. A failed push
  doesn't unblock anything; it raises a card.
- **Queued leads are pulled on suppression (Archie, 2026-12-01).** A lead sits in a Smartlead campaign
  from the moment it's added until Smartlead sends it. If a suppression or opt-out lands in that window,
  the engine **removes (or, if removal isn't possible, pauses) that lead in Smartlead before it can
  send**.
  - Every lead we add is recorded with its campaign and lead id, so a suppression finds every queued lead
    it covers (by address, domain, entity or business, the same scopes as our list).
  - The removal runs straight from the suppression write (not on the next tick), as a recorded external
    effect. If it fails, the inbox's campaign is paused and a card opens. The safe default is "stay
    paused", so nothing sends while the lead's status is unknown.
  - The adapter reads a lead's status back before reporting the touch as sent. A lead removed in time
    is marked `withdrawn`, never `sent`.
  - Our list stays the source of truth: the removal is a second lock, and `checkSend` already ran
    before the lead was queued.
- **Open and click tracking off on every campaign (Archie, 2026-12-01).** PECR covers tracking pixels,
  and click tracking rewrites links. Every campaign the engine creates sets both off.
  - A config check refuses any campaign whose settings have either on, and the adapter reads the
    settings back after creating a campaign and refuses to use one that doesn't match.
  - **We measure on replies and demo-page visits only** (the outcome ledger already records both). No
    open-rate or click-rate metric is built.
- **Migrations:**
  - core `0036_smartlead.sql`: `inboxes.provider_account_id`, `inboxes.provider_campaign_id`,
    `webhook_events(id PRIMARY KEY, provider, received_at, kind)`, `provider_leads(touch_id, provider,
    campaign_id, lead_id, email_hash, business_id, status: queued|sent|withdrawn|unknown, updated_at)`.
- **Gate checks:**
  1. Send idempotency (same task + args never sends twice).
  2. A suppressed address is never sent.
  3. A webhook replay is ignored.
  4. A forged or old webhook is refused.
  5. The bounce breaker trips on a synthetic spike.
  6. A sequence with 2 steps is refused.
  7. **A lead is queued, then suppressed (and separately: then opts out), and it never sends.** It ends
     `withdrawn`, and the fake provider records no send.
  8. **A failed removal pauses the inbox's campaign** and opens one card, and nothing sends.
  9. **A campaign with open or click tracking on is refused** (config check, and the read-back check on a
     fake that ignores the setting).
  10. A dry-run smoke test of 50 touches passes every guardrail.

### I4: GitHub

- Tools:
  - `gh_read_file`, `gh_search_code`: researcher, read-only, using the `X-MCP-Readonly` URL.
  - `gh_open_pr`: operator, `external: true`, lane `open`.
- **`gh_open_pr` rules, checked in code before the call:**
  - The branch must match `agent/<task_id>` (the task's own id).
  - Files must be under `brain/` or `playbooks/` only.
  - **Never** anything in `.github/CODEOWNERS` (read from that file, so the safety list has one source),
    nor `CLAUDE.md`, `.github/`, `packages/guardrails`, `guardrails.json`, `integrations.json`.
  - **For `playbooks/*/SKILL.md`: the front matter's `steps`, `tools`, `autonomy` and `budget_gbp` can't
    change.** Those are guardrails (they decide what a playbook may call). Only the text body can.
  - No deletes. At most 20 files and 200 KB per PR.
  - The PR body is generated by code: task id, sources, cost, and "agent-proposed, needs Archie".
- **Flag `GITHUB_PR_ENABLED` is off** (decision 4): `gh_open_pr` refuses before anything is recorded.
- You merge. Deploys stay manual (`workflow_dispatch`), so an agent PR can never deploy.
- **Prerequisite before the PAT exists:** branch protection on `main` that requires a PR. Without it, a
  Contents-write token could push straight to `main`. (It's also the cutover Stage 1d step CODEOWNERS
  needs.)
- **Gate checks:**
  1. Path refusals (each protected path).
  2. Branch refusal.
  3. Front-matter refusal.
  4. Flag-off refusal.
  5. PR body contents.
  6. The read tools can't write (URL is `/readonly` and the tool list is pinned).

### I5: Coinbase x402 buyer

- Starts with the **Workers build spike** (§1.6). If it fails, use the fallback and tell you.
- `x402_pay_fetch`: operator, `external: true`, `spends: true`, lane `open`, `max_cost_gbp` from config.
- **Every payment, in order:**
  1. Check the payee is on the allowlist and the price is under the per-payment cap (our code).
  2. Convert USD→GBP with the rate from config. Refuse if the rate is older than its `max_age_days`.
  3. Reserve on `BudgetObject`.
  4. `CdpX402Client`, with `exact` scheme only and spend controls set from the same config (second lock),
     with its tracker backed by our database.
  5. Settle, write the cost event and the `payments_ledger` row (`rail = 'x402'`, payer = us).
- **Testnet only** (`eip155:84532`) until you approve mainnet (decision 5). Mainnet is a config value
  that needs a recorded owner approval to change (rule 14), like spend tiers.
- The wallet secret stays in the key ring and is injected on live calls only.
- Phase 7's internal payer (the engine paying its own `/x402/*`) will reuse this tool. I'll only prove it
  can.
- **Gate checks:**
  1. Cap refusal, payee refusal, network refusal, stale-rate refusal.
  2. Budget reserved before signing.
  3. A retry never pays twice (effect key).
  4. A missing `spendControls` fails a test.
  5. A dry-run end-to-end against our own `/x402/*` with the fake facilitator, on testnet settings.

## 5. Cost per call (estimates; rechecked at each phase)

| Service | Unit | Price | Our config value |
|---|---|---|---|
| Exa search | per call (≤10 results incl. contents) | $0.007 [search] | £0.0055 |
| Exa contents | per page per content type | $0.001 [search] | £0.0008 |
| Apify | per run, capped | Actor-specific [unconfirmed] | `max_cost_gbp` per Actor, e.g. £0.50 |
| Smartlead | monthly plan | [unconfirmed]: needs a plan with API access | monthly, outside per-call |
| GitHub | per call | free (within API limits) | £0 |
| x402 buyer | per payment | seller's price + no CDP fee found [unconfirmed] | ≤ $0.10 cap (decision 5) |

**Monthly effect on `PLAN.md` §10 (Phase 4 column):**
- Exa at ~2,000 searches ≈ £11.
- Apify only if you approve an Actor.
- Smartlead replaces the £12 email line with the plan price (expected higher; confirmed in I3).

## 6. Decisions for you (my recommendation first)

1. **Lanes and which Apify Actors.**
   - Recommended: Exa and every Apify Actor are `paid_own_use` (feeds our own outreach, never an x402
     response or customer report).
   - **No Google Maps scrapers.** They break Google's terms and get round your place-ID-only rule. Google
     data comes from the official Places API (v4 Phase 6).
   - Each Actor is approved by name, with its terms checked and dated.
   - Alternative: decide a lane per Actor. Not needed until an Actor's terms say something different.
2. **Smartlead's sending model and timing.**
   - Recommended: the engine owns every touch. A 1-step campaign per inbox for first touches, thread
     replies for follow-ups, and no sequences (they would send follow-ups that skip suppression,
     cooldown and breakers).
   - Build it **as the email adapter inside v4 Phase 3** (Phase 3 item 4 already plans a real
     `EmailSender`), not as a separate track.
   - Alternative: build I3 now, before Phase 3. That means two send paths to keep in step.
3. **Warm-up.** Recommended: Smartlead runs its warm-up network. **This replaces the manual warm-up
   schedule in `PLAN.md` §9 step 4** (Archie, 2026-12-01). The §9 numbers (start ~10 a day, double weekly
   while bounces < 2% and complaints < 0.1%, cap 40) stay in `guardrails.json` as our hard cap. Our `inboxDailyLimit` stays the hard
   cap and the real limit is the lower of the two. Smartlead's bounce and complaint numbers feed our
   breakers through the webhooks.
4. **GitHub while Milestone B is frozen.** Recommended: build it now with read tools on and PR creation
   behind `GITHUB_PR_ENABLED`, **off** until you unfreeze brain PRs. Branch protection on `main` comes
   before the PAT. Playbook front matter can't be changed by an agent PR.
5. **x402 buyer spending.** Recommended: Base **testnet** only until you approve mainnet. On mainnet, start
   with:
   - a payee allowlist;
   - $0.10 per payment;
   - $5 per rolling 24 hours;
   - USDC on Base only, `exact` scheme only;
   - every payment reserved on `BudgetObject` first.

   You set the real numbers.
6. **Order of work.** Recommended:
   - I1 now. It's small and fixes the registry gaps, which help every later service.
   - Then I2 (Exa first, Apify only once you approve an Actor).
   - I3 inside v4 Phase 3.
   - I4 and I5 after that, both flag-off or testnet.

   Alternative: the brief's order, I1→I5 straight through, before v4 Phase 3.

## 7. What you'll need to create (none needed for I1)

Each goes into **Controls → Keys** unless it says otherwise. Never paste a key into chat or a file.

| Needed before | What | Where |
|---|---|---|
| I2 live (and the pinning run) | Exa account + API key → `EXA_API_KEY` | Controls → Keys |
| I2, only if you approve an Actor | Apify account + API token → `APIFY_TOKEN` | Controls → Keys |
| I3 live | Smartlead plan **that includes API access**; your sending inboxes added as Smartlead email accounts; API key → `SMARTLEAD_API_KEY`; webhook with signing on → `SMARTLEAD_WEBHOOK_SECRET`; a Bypass hostname for `/webhooks/*` (runbook `deploy.md`) | Smartlead dashboard + Controls → Keys + Cloudflare Access |
| I4 live | Branch protection on `main` first; then a fine-grained PAT for this repo only (Contents RW, Pull requests RW, no Workflows) → `GITHUB_AGENT_PAT` | GitHub settings + Controls → Keys |
| I5 testnet | CDP project + API key (`CDP_API_KEY_ID`, `CDP_API_KEY_SECRET`) + wallet secret (`CDP_WALLET_SECRET`); testnet USDC from the faucet | CDP portal + Controls → Keys |

## 8. Additions approved by Archie (2026-12-01)

All six decisions approved as recommended, plus:

1. **I3: queued leads are pulled on suppression.** A suppression or opt-out that lands after a lead is
   queued in a Smartlead campaign removes or pauses that lead in Smartlead before it sends. Our list stays
   the source of truth. Gate test: lead queued, then suppressed, never sends. (Built into I3 above.)
2. **I3: no open or click tracking.** Both off on every campaign; a config check refuses a campaign with
   either on. Measure on replies and demo-page visits only. (Built into I3 above.)
3. **Sending domains and warm-up start now, ahead of the Phase 3 code.** A checklist item in
   `docs/live-cutover.md` (Stage 6): buy the sending domains, add the inboxes to Smartlead, start
   Smartlead warm-up. **Smartlead's warm-up replaces the manual warm-up schedule in `PLAN.md` §9**; the
   engine's limits stay the hard cap (decision 3).
4. **Docs hosts allowlisted** for Exa, Apify, Smartlead and Coinbase. Each service's docs are re-read
   first-hand at the start of its phase and §1 updated wherever they've changed (done for Exa, Apify, the
   CDP buyer page and Smartlead signing on 2026-12-01).

I1 is built: gate 12/12, `docs/gates/integrations-I1.md`. Approved by Archie, with two fixes for I2
(below).

## 9. Fixes approved by Archie before I2 (2026-12-01)

1. **Lane mismatch:** `send_email` (and the v4 send node, which uses its registration) accept
   `paid_own_use`; customer and x402 paths still refuse it. Gate test: a paid_own_use outreach task that
   used `exa_search` sends through `checkSend`.
2. **Double charge on retry:** effects are recorded for any tool with `max_cost_gbp`, like external
   tools; the Apify handler passes our cap as Apify's own per-run max charge (USD, rounded down).

Both are built and in the I2 gate (13/13, `docs/gates/integrations-I2.md`). Stopped for Archie before I3.
