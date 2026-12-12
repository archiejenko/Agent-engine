# Go-live gaps (Archie's decisions, 2026-12-12): gate report

Checks: [`outbound-phase-go-live-checks.md`](outbound-phase-go-live-checks.md) (`pnpm gate:outbound --phase go-live`, 5/5 passed).
Runbook: [`docs/runbooks/outbound-go-live.md`](../runbooks/outbound-go-live.md) (order A → B → C → D; "US first" dropped).

## What was decided and built

1. **Guards between the first load and mapping.**
   - `prod:first-load load` refuses unless the global switch and `market_map`'s own switch are both ON. It checks at the start and before every chunk, and fails closed if it can't read them.
   - When the load starts, it writes a lock row (`first_load:in_progress`) in core `controls`. The row is cleared only after the load is verified.
   - While the lock exists, the `map_cells` job, `runMarketMap` and `map_cell` refuse first, even with every switch off.
   - Tested: zero Maps calls and every row of every table unchanged.
   - A load that stops part-way keeps the lock.
2. **Sources.**
   - Migration facts 0010 seeds the `treg_local_business` row, not connected, exactly as in sources.json, including the registry hash.
   - Controls → Sources has Connect and Disconnect, with the source id typed back. It's on the rule 18 non-approval list and raises an alert.
   - The Map preflight reads that row.
   - A first load never carries `sources`, because it's configuration seeded by migration.
3. **Secrets Store (cutover Stage 1b).**
   - `wrangler.jsonc` binds `TREG_API_TOKEN`, `NEVERBOUNCE_API_KEY` and `GEMINI_API_KEY`, with `CF_ACCOUNT_ID` and `SECRETS_STORE_ID` as placeholders.
   - `pnpm cf:deploy` runs `pnpm check:secrets-store` first and refuses until they're filled in.

## Protocol

| Step | Result |
|---|---|
| `pnpm check` (typecheck, lint, every test) | passed: 189 files, 1,619 tests, none skipped |
| Pass and fail tests for every rule | see the checks file: 5 criteria, 29 named tests |
| Architecture tests | passed (`tests/architecture.test.ts`, in the gate) |
| Migration facts 0010 up/down | passed (placement up → down → up, plus 2 data tests) |
| `rehearse:prod` on a copy of production | passed: core 30 → 47, facts 10, telemetry 6; "the deploy may go ahead" |
| Placement | passed (unchanged: the row is in `sources`, facts) |
| End-to-end on fakes | Phase 7 gate 13/13, Phase 8 preflight gate 9/9 |
| 390 px | passed: Controls → Sources (screens in `docs/screens/go-live/`) |

## Old tests that changed (and why)

- **`tests/first-load.test.ts`:** `coreWithQueue` now also writes the two switches ON by default. The "says go" cases must now satisfy the new rule; the refusal cases are unchanged.
- **`apps/api/src/app.test.ts`:** the health count for facts goes from 9 to 10, for migration 0010.
