# Phase outbound-phase-1 gate report

Generated 2026-12-05T01:12:03.189Z on SYNTHETIC data with fake external systems.

| Criterion | Status | Evidence |
|---|---|---|
| Migrations core 0040–0044, facts 0007, telemetry 0006 run up, down and up again; every table in one store | passed | "the split migration runs up, down and up again": 1/1 passed; "every table is in exactly one store": 1/1 passed; "no foreign key crosses a store": 1/1 passed; "the append-only triggers still refuse UPDATE and DELETE": 1/1 passed |
| The lead-burn ledger is append-only; an allocation needs an approval id | passed | "allocation_events is append-only": 1/1 passed; "a campaign allocation with an empty approval id": 1/1 passed; "an allocation without an approval id": 1/1 passed |
| Contracts: deterministic cell ids, origin is never a lane, business origins one per origin | passed | "cell ids are deterministic": 1/1 passed; "passes: a well-formed cell": 1/1 passed; "a cell id that doesn't match its parts": 1/1 passed; "origin is never a lane word": 1/1 passed; "business origins: one row per origin": 1/1 passed |
| Offers (D6): web_build only is fulfilment-ready; rank only for marketing and reputation | passed | "the shipped config loads; web_build is the only fulfilment-ready offer": 1/1 passed; "a duplicate offer": 1/1 passed |
| Config refuses a paid tool without max_cost_gbp (and other unsafe tool shapes) | passed | "every spending tool has max_cost_gbp and a provider cap": 1/1 passed; "a paid tool without max_cost_gbp is refused": 1/1 passed; "a header cap on a server with no cap header": 1/1 passed; "a server that can't be pinned must say why": 1/1 passed; "a caller-visible header that our code sets": 1/1 passed |
| Each new paid tool is effect-recorded: a crash after the call never calls or charges twice | passed | "each paid tool is effect-recorded": 1/1 passed; "over treg's cap (402 route_max_cost) is refused": 1/1 passed |
| treg through the registry: dry run is free and offline, args refused before the network, status never cached, pins enforced | passed | "dry run (kill switch on): no network, no key, £0": 1/1 passed; "maps_scrape_start: body = caller args + fixed args": 1/1 passed; "refuses before the network": 1/1 passed; "people_email_find: domain match strict": 1/1 passed; "maps_scrape_status is never served from the cache": 1/1 passed; "an unpinned treg tool runs dry only": 1/1 passed |
| The NeverBounce key never reaches a URL we keep, a log, an effect or a cost event (planted-key scrub) | passed | "the fake sees the key as a secret query NAME only": 1/1 passed; "a refusal that echoes the key and a network error that names the URL never leak it": 1/1 passed |
| Node cost on fakes is within 1.5x of the plan's estimate | passed | "node cost on fakes is within 1.5x": 1/1 passed |
| Gemini (D3) behind ModelClient: grounding and Batch; Claude refuses grounding | passed | "grounding tools are sent with the generateContent names": 1/1 passed; "Claude refuses a grounded request": 1/1 passed; "submits inline requests keyed by custom id": 1/1 passed |
| CRM on business_id: a us-fl business shows at stage mapped; old CH-number links still work | passed | "a mapped US business is listed at stage mapped": 1/1 passed; "old CH-number links and gb-ch ids both open the UK company": 1/1 passed; "a malformed id is refused with 400": 1/1 passed |
| Architecture: agents can't change the safety layer; keys read in one place | passed | "agent-facing code never writes kill switches": 1/1 passed; "every safety path has an owner": 1/1 passed; "only packages/infra/src/keys.ts calls KeyStore.reveal": 1/1 passed |

Fakes only: £0 external spend. treg, NeverBounce and Gemini fixtures are shaped from each provider's docs (read first-hand 2026-12-05), not recorded from live calls.
The new treg and NeverBounce tools ship unpinned (NeverBounce publishes no schema, so it is exempt with a note), so they run dry only until Archie pins them in Phase 8.
