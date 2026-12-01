# Phase integrations-I2 gate report

Generated 2026-12-01T21:47:05.185Z on SYNTHETIC data with fake external systems.

| Criterion | Status | Evidence |
|---|---|---|
| Fix 1. A paid_own_use outreach task that used exa_search sends through checkSend, and every send check still runs | passed | "a paid_own_use outreach task that used exa_search sends through checkSend": 1/1 passed; "the same send still refuses a suppressed address": 1/1 passed |
| Fix 1. Customer paths still refuse paid_own_use: customer reports, the x402 and human-check callers, and the full paid-lane scenario | passed | "a customer report still refuses a paid_own_use task": 1/1 passed; "the x402 and human-check callers still can't read paid_own_use data": 1/1 passed; "every step of the scenario holds": 1/1 passed |
| Fix 1. The graph's send step (send_email's own registration) compiles for paid_own_use | passed | "the graph's send step": 1/1 passed |
| Fix 2. A variable-cost run is effect-recorded before it runs; a crash after it ran never runs or pays for it again | passed | "the run is recorded as an effect BEFORE it runs": 1/1 passed; "a crash after the Actor ran: the retry is refused, the Actor ran ONCE": 1/1 passed; "a retry after a completed run gets the first result back": 1/1 passed; "a budget refusal records the effect as not happened": 1/1 passed |
| Fix 2. Our cap goes to Apify as its own per-run max charge (USD, rounded down), set by config, never by the caller | passed | "the call carries maxTotalChargeUsd": 1/1 passed; "the caller can't set the cap or the Actor": 1/1 passed; "USD conversion always rounds down": 1/1 passed; "a variable-cost tool with no provider cap is refused": 1/1 passed |
| Exa fixtures (Exa's own text format) are read per tool into typed JSON; unreadable text is an error | passed | "search: titles, URLs, dates and highlights": 1/1 passed; "fetch: the page text is kept as data": 1/1 passed; "an unreadable response is a format error": 1/1 passed; "exa_search: untrusted, parsed, cached": 1/1 passed |
| The fetch cache: a repeat inside the shelf life is served from the cache at £0 | passed | "a repeat inside the shelf life is a £0 cache hit": 2/2 passed |
| Personal data: people searches and personal profiles are refused before the network; authors' names are dropped before anything is stored | passed | "refuses a people search (LinkedIn profiles) before the network": 1/1 passed; "refuses a personal-site search before the network": 1/1 passed; "refuses a personal LinkedIn profile before the network": 1/1 passed; "refuses a Facebook page before the network": 1/1 passed; "the author is never read": 1/1 passed; "cached without the author's name": 1/1 passed |
| Cost control by config: at most 10 results and one page per call; unknown arguments refused | passed | "refuses more than 10 results": 1/1 passed; "refuses two pages in one call": 1/1 passed; "refuses an argument we don't allow": 1/1 passed; "the shipped config refuses people searches and caps results at 10": 1/1 passed |
| Drift: an unreadable response pauses the source, opens one decision and is still costed; normal variation never looks like drift | passed | "a response in a format we can't read pauses the source": 1/1 passed; "never look like drift": 1/1 passed |
| Per-call cost on fakes is within 1.5x of the estimate from Exa's pricing page | passed | "cost per call on fakes is within 1.5x": 1/1 passed |
| Keys never reach the cache, results or logs (a server echoing the key back included); the planner sees our descriptions only | passed | "a key never appears in any result": 1/1 passed; "the planner sees both tools with OUR descriptions": 1/1 passed |
| Every I1 check still holds (registry, pins, dry run, lanes, safety-layer tests) | passed | "an unlisted remote tool can't be called": 1/1 passed; "a changed schema is refused": 1/1 passed; "dry run (kill switch on, the default) never touches the network": 1/1 passed; "reserves the max BEFORE the call": 1/1 passed; "only the MCP adapter reads a server's tool list": 1/1 passed; "every safety path has an owner": 1/1 passed |

Fakes only. The Exa fixtures use the exact text format of Exa's own MCP server (exa-labs/exa-mcp-server src/tools/webSearch.ts and webFetch.ts, read first-hand 2026-12-01); they weren't recorded from a live call, because there's no key in the build session.
Exa's tools still ship unpinned, so they run dry only until Archie runs `pnpm integrations:pin exa` and merges the reviewed pins. Its source `exa` stays unconnected until an approved opportunity needs it.
The Apify Actor in the fix-2 tests is a test fixture: no Actor is approved and the shipped config lists none.
`pnpm check` (typecheck + lint + every test) was green before the commit that carries this report.
