# Phase integrations-I1 gate report

Generated 2026-12-01T21:46:59.688Z on SYNTHETIC data with fake external systems.

| Criterion | Status | Evidence |
|---|---|---|
| 1. An unlisted tool is refused (not registered, and not offered by the server URL) | passed | "an unlisted remote tool can't be called": 1/1 passed; "the URL offers only OUR tools": 1/1 passed |
| 2. A schema change is refused, pauses the source (schema_drift) and opens one decision | passed | "a changed schema is refused, pauses the source as schema_drift and opens ONE decision": 1/1 passed |
| 3. A tool with no pin runs dry only | passed | "a tool with no pin runs dry only": 1/1 passed |
| 4. Every result is untrusted, also when rule 17 replays an earlier result | passed | "live: the result is untrusted": 1/1 passed; "an external call's untrusted result comes back untrusted on replay": 1/1 passed |
| 5. A key never appears in a result, call log, cost event or the transport's record | passed | "a key never appears in any result": 1/1 passed; "the key goes in a header, never the URL": 1/1 passed |
| 6. Cost events are written (a cache hit costs £0) and effects are recorded | passed | "live: the result is untrusted, a cost event is written": 1/1 passed; "comes back untrusted on replay": 1/1 passed |
| 7. Dry run and sandbox make zero network calls, including tools that spend money | passed | "dry run (kill switch on, the default) never touches the network": 1/1 passed; "the sandbox never touches the network": 1/1 passed |
| 8. A variable-cost tool reserves its maximum before the call, settles the real cost, and keeps the max on an unknown failure | passed | "reserves the max BEFORE the call": 1/1 passed; "on an unknown failure the max stays counted": 1/1 passed; "a cost above the reserved max raises an overrun alert": 1/1 passed; "can't run live without the hard budget": 1/1 passed; "in dry run nothing is reserved": 1/1 passed; "a variable-cost tool must spend": 1/1 passed |
| 9. A bad config is refused (never-allowed tool, unknown key, missing source, lane wider than its source, duplicate name); Exa's agent_run is never allowed | passed | "refuses a never-allowed tool, an unknown key, a missing source and a lane wider than its source": 1/1 passed; "never allows Exa's agent_run": 1/1 passed; "every integration key is in the catalogue": 1/1 passed |
| 10. Lanes and roles: paid data never reaches an open-lane task; only researchers call research tools | passed | "an open-lane task can't call a paid_own_use tool": 1/1 passed; "only the researcher role may call a research tool": 1/1 passed |
| 11. The real MCP adapter (official client) works over the wire and inside workerd; the production Worker still builds and runs | passed | "calls one tool and returns its JSON": 1/1 passed; "refuses a response over the size cap": 1/1 passed; "reads a tool schema and calls the tool from inside a Worker": 1/1 passed; "worker": 2/2 passed |
| 12. Safety layer: new files are CODEOWNERS-protected; no code but the adapter reads a server's tool list; tools are registered in one place | passed | "every safety path has an owner": 1/1 passed; "only the MCP adapter reads a server's tool list": 1/1 passed; "integration tools are registered in one place": 1/1 passed |

Fakes only: a recorded-fixture MCP client, a fake key store and an in-process fake MCP server for the real adapter. No key exists in the build session and nothing called a real server.
Exa's tools ship unpinned, so they run dry only until Archie runs `pnpm integrations:pin exa` with EXA_API_KEY and merges the reviewed pins (I2).
`pnpm check` (typecheck + lint + every test) was green before the commit that carries this report.
