# Outbound phase 2: Market Map

Plan: `PLAN-outbound.md` §11 Phase 2 (approved 2026-12-05). Checks: `pnpm gate:outbound --phase 2` →
`docs/gates/outbound-phase-2-checks.md` (11/11 passed). Fakes only: **£0 external spend**.

## What was built
- **Config**:
  - `maps-categories.json`: 20 pilot Google Maps categories, each crosswalked to SIC and NAICS codes.
  - `mapping.json`: the £50 budget, £1.50 per cell, a re-map every 30 days, 10 Greater Manchester
    boroughs plus Hillsborough and Pinellas, the free-mail list, signal thresholds and assumed rates.
  - `us-registry-counts.json`: built by `pnpm sources:cbp` from the committed Census County Business
    Patterns 2023 file. Its sha256 is checked against the manifest (decision D8).
- **Storage**:
  - Migration facts 0008 `cell_members` (with a down file; placed in facts).
  - Cell, run, member and contact stores.
  - The mapping budget read: settled spend plus the cap of every job in flight; simulated runs are never
    counted.
  - Burn reads from allocations, real sent touches and the suppression list.
- **`map_cell@1`** (deterministic, no model anywhere). One cell per call:
  1. Free validate.
  2. Budget check.
  3. Start, with the £1.50 cap sent as treg's hold and an effect-recorded idempotency key.
  4. Poll, fetch the results link and download.
  5. Strict CSV parse.
  6. Place each row by postcode or ZIP.
  7. Resolve each row to Companies House, or give it a `bz:` id.
  8. Store members, contacts, origins (`local`) and businesses.
  9. Aggregate.
  10. Settle the real cost.

  A re-map turns new businesses, lost websites and rating moves of 0.3 or more into signals.
- **Strict parser**:
  - Unknown columns (reviews, owner names) are never read.
  - Free-mail addresses become a flag only.
  - Social pages don't count as websites.
  - A missing column is refused as `schema_drift`.
- **Rules**:
  - The registry refuses any tool but the four mapping ones for this step.
  - The graph compiler's new `mapping` rule refuses a mapping graph containing anything else.
- **Mapper job** `map_cells` (on the cron):
  - Always defines the 240 cells and refreshes registry counts (free).
  - Spends only when the `market_map` playbook may act and the Maps source is connected (yours, in
    Phase 8).
- **Map tab** (`#/map`): a category × place grid. You can colour it by:
  - an offer's expected margin (labelled **assumed**);
  - no-website or low-rating density;
  - lead burn.

  Tapping a square opens a sheet with:
  - registry vs Maps;
  - coverage and match rate;
  - densities;
  - offer fit and margin per offer;
  - burn (mapped, approved, contacted, cooling down, opted out, never contacted);
  - runs and cost.

  Every figure is computed by the API (`/api/map/cells`, `/api/map/cells/:id`).
- **Eval set** `evals/map_cell/` covers a UK and a US file with known answers and planted review text,
  owner names and gmail/yahoo addresses. Result: known answers 2/2, personal data kept 0.

## Protocol
| Check | Result |
|---|---|
| `pnpm check` (typecheck + lint + tests) | pass (lint: the same 7 warnings and 1 info as before, none new) |
| Full suite | **163 files, 1,308 tests passed, 0 skipped** (before: 160 files, 1,268) |
| Pass + fail test per new rule | yes: see the checks report |
| Hard-gate test | n/a until Phase 3 |
| Architecture tests | pass |
| Migrations up/down + placement | pass (suite); **prod-copy rehearsal** `pnpm rehearse:prod`: core 44, facts 8, telemetry 6, nothing misplaced, no cross-store foreign key |
| End-to-end smoke on fakes | n/a until Phase 4 (the mapper runs end to end on fakes in `map-cell.test.ts`) |
| Cost on fakes ≤ 1.5× estimate | pass: a mapped cell settles to £0.0105 (7 rows with email × £0.0015) against £0.30 × 1.5 |
| UI at 390 px | Map seeded (UK, US), cell sheet, empty, error: no sideways scroll. Screens in `docs/screens/outbound-2/` |
| CI | green: https://github.com/archiejenko/Agent-engine/actions/runs/47511202737 (commit 2fcf430) |

## Changed old tests (why)
- `graph/nodes.test.ts`: the catalogue and the deterministic-node list now include `map_cell`.
- `nodes/evals.test.ts`: 11 eval sets (was 10).
- `app.test.ts`: health reports facts 8.
- `placement.test.ts`: lists facts 0008.
- `tests/os-country.test.ts`: the Census manifest lists the new CBP file.

## Found and fixed during the phase
- **Phase 1 bug:** `maps_scrape_validate` returned raw JSON while its sibling tools were parsed. All four
  share one source, and the source registry keeps one response fingerprint per source, so validate then
  start was flagged as format drift and paused the source. Validate now has its own strict parser
  (`treg_scrape_plan`), with pass and fail tests.
- On phones, the dashboard's stacked-table rule turned the grid into a 19,000-pixel list. The Map grid now
  stays a grid that scrolls sideways inside its own box only.

## Deviations
- **Maps attributes are stored in `cell_members`, not as claims**, because claims are keyed by Companies
  House number. Deltas become `signals` (untrusted, `paid_own_use`).
- **UK registry counts come from the companies we hold** (an SQL count by SIC × borough). The plan named a
  separate `import-cell-registry.ts` script for the bulk file; it isn't needed. UK rows are placed by the
  postcodes of companies we hold (known bias 25). There is no ONS postcode file on Workers.
- **Ads and rank deltas** aren't produced: they aren't in the Maps file. Rank comes with Local Falcon
  (reports).
- The Census file is the 2023 edition, the newest published. NAICS 811114 has no establishments in the
  pilot counties. Hairdresser, barber and beauty salon share SIC 96020 (known bias 27).
- The CBP file is **13 MB**, committed whole as D8 said, so its hash matches Census's own file.
- `cost_events.cell_id` isn't filled yet. Cell cost lives on `market_cell_runs` and `market_cells`.
- Tags still can't be pushed from this session: `outbound-phase-2` is a local tag.

## Anything you need to do
Nothing now. Before Phase 8, mapping needs three things from you:
1. Connect the Maps source.
2. Pin the treg tools.
3. Approve a recorded spend-tier raise for the `market_map` playbook. Its daily cap is the default £5,
   and the £50 mapping run needs more.

treg's real billing (hold, then charge per row with an email) is confirmed on the first live call.
