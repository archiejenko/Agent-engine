# Phase OS M0b gate report

Generated 2026-12-01T14:52:24.694Z on SYNTHETIC data with fake external systems.

| Criterion | Status | Evidence |
|---|---|---|
| UK parity with M0: every company keeps its M0 sector and place (runs first) | passed (synthetic) | tests/os-country.test.ts › UK parity: passed (2,000-row synthetic Companies House world; M0's rule written out independently in the test). |
| Ingest sets sector and place (synthetic UK universe) | passed (synthetic) | 1814 of 1814 businesses have a sector straight after ingest; 1814 have a place. |
| Backfill: 100% of businesses have a sector (a mission sector, other or unclassified); place share reported | passed (synthetic) | 1814 of 1814 (100.0%) have a sector (0 unclassified); 1814 (100.0%) have a place. By sector: {"dental":218,"electrical":257,"other":1339}. |
| Backfill is resumable, idempotent, and the dry run writes nothing | passed (synthetic) | dry run counted 1814 and wrote 0; stopped after 400, resumed for 1414; a second run found 0 to do. |
| MissionSource lists missions (v4 opportunities + running experiments) | passed (synthetic) | 0 mission(s) on the synthetic world, as expected before v4 Phase 4 (no approved opportunity, no running experiment). Hand-computed fixtures, UK and US: packages/infra/src/__tests__/missions.test.ts. |
| Every mission-sector code is on its official list (Companies House SIC 2007, Census NAICS 2022) | passed | Dental: SIC 2007 86230 Dental practice activities; NAICS 2022 621210 Offices of Dentists · Joinery: SIC 2007 16230 Manufacture of other builders' carpentry and joinery; SIC 2007 43320 Joinery installation; NAICS 2022 321911 Wood Window and Door Manufacturing; NAICS 2022 321918 Other Millwork (including Flooring); NAICS 2022 238350 Finish Carpentry Contractors · Plumbing: SIC 2007 43220 Plumbing, heat and air-conditioning installation; NAICS 2022 238220 Plumbing, Heating, and Air-Conditioning Contractors · Electrical: SIC 2007 43210 Electrical installation; NAICS 2022 238210 Electrical Contractors and Other Wiring Installation Contractors · Cafes: SIC 2007 56102 Unlicenced restaurants and cafes; NAICS 2022 722515 Snack and Nonalcoholic Beverage Bars · Accountants: SIC 2007 69201 Accounting and auditing activities; SIC 2007 69202 Bookkeeping activities; SIC 2007 69203 Tax consultancy; NAICS 2022 541211 Offices of Certified Public Accountants; NAICS 2022 541213 Tax Preparation Services; NAICS 2022 541219 Other Accounting Services. Missing: none. Lists: 731 SIC codes (retrieved 2026-11-30); 1012 NAICS 2022 codes (retrieved 2026-12-01). |
| US (fixtures): NAICS 2022 sector with its version; county by 5-digit FIPS via ZCTA; approximate flag; unclassified vs other | passed (synthetic) | dentist → dental (naics:2022:621210), Miami-Dade County 12086; coffee bar → cafes; full-service restaurant → other, ZIP 33199 has no ZCTA → no place (zip-without-zcta:33199); ZIP 32008 crosses county lines → Lafayette County 12067, approximate=true; no US source → unclassified, no place. Coverage: {"total":5,"with_sector":5,"classified":4,"unclassified":1,"with_place":3,"approximate_place":1,"by_sector":{"cafes":1,"dental":1,"other":1,"plumbing":1,"unclassified":1}}. |
| Migrations facts 0006 + telemetry 0005 apply and reverse; storage reads | passed (synthetic) | packages/storage/src/__tests__/os.test.ts: 4/4 tests passed |
| Placement: every table in one store, no cross-store SQL or foreign key | passed (synthetic) | packages/storage/src/__tests__/placement.test.ts: 22/22 tests passed |
| Config: sectors (SIC + NAICS), places (UK + US), steps, tokens | passed (synthetic) | packages/config/src/os.test.ts: 24/24 tests passed |
| Contracts: agent actions, versioned industry codes, the mission block | passed (synthetic) | packages/contracts/src/__tests__/missions.test.ts: 8/8 tests passed |
| Mission read model on hand-computed fixtures (UK and US); the live-feed writer | passed (synthetic) | packages/infra/src/__tests__/missions.test.ts: 10/10 tests passed |
| Sector/place classifier and backfill, both markets | passed (synthetic) | packages/verification/src/__tests__/sector-place.test.ts: 7/7 tests passed |
| Ingest classifies every Companies House company in the same step | passed (synthetic) | packages/verification/src/__tests__/pipeline.e2e.test.ts: 4/4 tests passed |
| agent_actions written at node start and end by a real graph run (no duplicates on re-delivery) | passed (synthetic) | apps/api/src/run-state.test.ts: 1/1 tests passed |
| /api/live (SSE, Last-Event-ID) and /api/live/recent; forced-failure hook off on the Worker | passed (synthetic) | apps/api/src/live.test.ts: 6/6 tests passed |
| Generated CSS and TS tokens are fresh | passed (synthetic) | tests/os-tokens.test.ts: 1/1 tests passed |
| Approvals: os/ writes only to decide or the engine switches; routing; pill | passed (synthetic) | tests/os-approvals.test.ts: 7/7 tests passed |
| Browser at 390 px: shell, seeded/empty/simulated-off, live, fallback, forced failure, reduced motion, routes, empty states, manifest, confirms, decisions path | passed (synthetic) | tests/os-shell.test.ts: 19/19 tests passed |
| No sideways scroll on any page at 390 and 1440 px (seeded and empty) | passed (synthetic) | tests/mobile-layout.test.ts: 19/19 tests passed |
| Country-aware: UK parity, the lane rule (x402 and reports never read sector), Census fixtures hashed with source and date | passed (synthetic) | tests/os-country.test.ts: 4/4 tests passed |
| Home-screen install on Archie's iPhone behind Cloudflare Access | live pending | Manifest, icons and apple-mobile-web-app tags are served and tested; the manifest link sends the Access cookie (crossorigin=use-credentials). Only Archie's device behind Access can confirm the installed icon. |
| Sector/place backfill on production data | live pending | Runs as the one-off Worker job Archie approves from a decision card (v4 Phase 3, next). Locally: pnpm backfill:sector-place. |
| US sector and place on real US businesses | live pending | No US business exists until v4 Phase 6 (Florida pack). Its sources (NPPES, SAM.gov, websites) plug in through the UsInputSource interface; until then US businesses are unclassified with no place. |

Synthetic world (fake Companies House files through the normal pipeline, fake model), US fixtures and committed Census files. Dry-run throughout; nothing sent, charged or deployed.
Browser checks (tests/os-shell.test.ts):
✓ the shell at 390 px › renders every tab with the bottom bar and pill, no sideways scroll (seeded data)
✓ the shell at 390 px › renders every tab with the bottom bar and pill, no sideways scroll (empty data)
✓ the shell at 390 px › every control in the shell is at least 44 × 44 px
✓ the shell at 390 px › the type never goes under 11 px on the new screens
✓ simulated data stays off unless switched on (rule 10) › the pill counts the real agent only; switching the setting on adds the simulated one
✓ live events › arrive over server-sent events
✓ live events › fall back to polling when the stream is blocked, within 30 s
✓ one failed query doesn't take the page down › the forced-failure panel shows its error; every other panel renders
✓ motion only for real events, and none under reduced motion › the live pulse animates normally and is static with prefers-reduced-motion
✓ motion only for real events, and none under reduced motion › no motion when nothing is happening
✓ status colours always carry their cue › live has a halo, earning a ring; the cue matches tokens.json
✓ old routes › each lands on a page that renders (no blank, no 'Nothing here')
✓ old routes › /controls opens the engine sheet
✓ empty states › each one offers an action and says what it costs
✓ home screen (iOS) › serves the manifest (standalone, navy) and every icon it names
✓ engine controls sit behind a confirm › pause asks first; cancel changes nothing; confirm pauses; resume undoes it
✓ engine controls sit behind a confirm › Go live can't be pressed: dry run is enforced in this build (rule 9)
✓ engine controls sit behind a confirm › stop everything switches external actions off and pauses the queue
✓ one decisions path (rule 18) › a decision resolves only through /api/decisions/:id/decide, with a recorded approval
