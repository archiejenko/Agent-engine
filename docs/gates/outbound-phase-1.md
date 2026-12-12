# Outbound phase 1: Foundations

Plan: `PLAN-outbound.md` §11 Phase 1 (approved 2026-12-05). Checks: `pnpm gate:outbound --phase 1` →
`docs/gates/outbound-phase-1-checks.md` (12/12 passed). Fakes only: **£0 external spend**.

## What was built
- **Migrations** (each with a down file): core 0040 `offers`, `offer_research`, segment labels; 0041
  `market_cells`, `market_cell_runs`, `plan_proposals`, `cell_rejections`; 0042 `campaign_allocations`
  (an approval id is required) and `allocation_events` (append-only); 0043 `origin`, `offer_id`,
  `contact_kind`, `lia_ref` on touches, opportunities, inboxes and cost events; 0044 `cross_sell_log`,
  `candidate_icps`; facts 0007 `business_origins`, contact provenance and verification result,
  `sources.retain_days`; telemetry 0006 audit `lia_ref`/`origin`/`cell_id`. All placed (placement test).
- **Contracts** (`packages/contracts/src/outbound.ts`): `Origin` (icp | signal | local, never a lane),
  offers, deterministic cell ids, `MarketCell`, allocation states and what each allows, `CampaignAllocation`,
  `BusinessOrigin`, `VerifyResult`.
- **Offers config** (`offers.json`): five offers, all prices assumed; `web_build` is the only
  fulfilment-ready one (D6); `uses_rank` only on `marketing` and `reputation` (your Local Falcon change).
- **Integrations** (`integrations.json`, `keys.json`, `sources.json`):
  - treg Maps (`maps_scrape_validate` free, `maps_scrape_start` capped £1.50, status, results) and the
    treg people email finder (strict domain match, £0.04 cap, no LinkedIn or phone finders);
  - NeverBounce `verify_email` (£0.0063 fixed);
  - Gemini for `icp_research` and `list_build` (D3).
  The config loader now refuses any tool that spends without `max_cost_gbp` and a provider cap.
- **REST transport** (`packages/ports/src/rest.ts`, `treg.ts`, `neverbounce.ts`): one call to one
  endpoint, a timeout and size cap, treg's cost cap header and idempotency key, error mapping (402 over
  cap = nothing charged). NeverBounce's key travels only inside the adapter's URL and is scrubbed from
  every error.
- **Gemini** grounding tools and a Batch adapter behind `ModelClient`; the Claude adapter refuses a
  grounded request.
- **CRM on `business_id`**: storage, API, CSV and dashboard. A US business found on Maps shows at the
  new stage `mapped` ("Nothing until a campaign you approve includes it"). Old `/crm/<CH number>`
  links still work; a bad id gets 400.
- **Gate script** `pnpm gate:outbound --phase N`.
- **Docs**: `decisions.md` (D1–D9, D2 overriding integrations decision 1 and the place-id-only rule
  for `treg_local_business`, D3 Gemini, every paid tool effect-recorded); CLAUDE.md §1 (pause lifted
  for this overhaul only) and §2 (Gemini); PLAN-outbound.md §10 costs and §12a decisions.

## Protocol
| Check | Result |
|---|---|
| `pnpm check` (typecheck + lint + tests) | pass (lint: the same 7 warnings and 1 info as Phase 0, none new) |
| Full suite | **160 files, 1,268 tests passed, 0 skipped** (before: 154 files, 1,219) |
| Pass + fail test per new rule | yes: see the checks report (each criterion lists its tests) |
| Architecture tests | pass (safety layer, keys, storage access) |
| Migrations up/down + placement | pass (suite: up → down → up identical schema); **prod-copy rehearsal** `pnpm rehearse:prod`: core 30 → 44, facts 7, telemetry 6, 0 FK violations, nothing misplaced |
| Cost on fakes ≤ 1.5× estimate | pass (`maps_scrape_start`, `people_email_find`, `verify_email`); no paid tool without `max_cost_gbp` (loader refuses it) |
| UI at 390 px | CRM list (seeded, empty, error), board error, US company, UK company, company error: no sideways scroll. Screens in `docs/screens/outbound-1/` |
| CI | green: https://github.com/archiejenko/Agent-engine/actions/runs/47461246048 (commit 12c4361) |

## Changed old tests (why)
- `placement.test.ts`: lists the 7 new migrations, and expects the new `allocation_events` triggers.
- `app.test.ts`: health now reports 44 migrations (core 44, facts 7, telemetry 6).
- `integrations.test.ts`, `integrations-exa.test.ts`, `integrations-lanes.test.ts`: the pinning helper
  now pins only the Exa server (the new servers have their own pin tests). The "repeat is a £0 cache
  hit" tests now expect a same-task repeat to be an **effect replay** (Exa is now effect-recorded, as
  every paid call must be); another task's repeat is still the £0 cache hit.

## Found and fixed during the phase
- The CRM company page asked the Companies House facts endpoint about a US business (error shown in
  red). It now shows facts only for UK companies and says why otherwise.
- `MarketCell.offer_fit` needed a partial record (Zod 4 makes an enum-keyed record require every key).

## Deviations
- `cost_events` already had `node_id` and `opportunity_id`; 0043 adds only `origin` and `cell_id`.
- Contracts live in one file (`outbound.ts`), not three (`outbound`, `offers`, `cells`).
- MapsData's CSV has **no place id** (17 columns, read first-hand). `external_ids(places_id)` stays
  empty for this source; Phase 2 anchors rows by name + postcode/ZIP + domain and re-places rows by
  postcode (city scrapes leak rows from outside the city).
- treg path parameters are sent as query parameters, and NeverBounce's error statuses and price are
  assumed. Both are confirmed on the first live call (Phases 8 and 9).
- **Tags can't be pushed from this session** (the git proxy refuses tag pushes). `outbound-phase-1` is
  a local tag on the commit below; please tag it from your machine if you want it on GitHub.
- `maps_scrape_start` (£1.50 cap) is above the `sme_outreach` task budget. Phase 2's `map_cell` tasks
  get their own budget.

## Anything you need to do
Nothing now. Before Phase 4 (`list_build`): Google's terms for Maps grounding say grounded results
must show "Google Maps" source links. I'll design the list-build output to keep and show those links
unless you say otherwise.
