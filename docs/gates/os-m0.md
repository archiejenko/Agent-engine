# Phase OS M0 gate report

Generated 2026-11-30T21:39:09.967Z on SYNTHETIC data with fake external systems.

| Criterion | Status | Evidence |
|---|---|---|
| Ingest sets sector and place (synthetic universe) | passed (synthetic) | 1814 of 1814 companies have a sector straight after ingest; 1814 have a place. |
| Backfill: 100% of entities have a sector (including other); place share reported | passed (synthetic) | 1814 of 1814 (100.0%) have a sector; 1814 (100.0%) have a place. By sector: {"dental":218,"electrical":257,"other":1339}. |
| Backfill is resumable, idempotent, and the dry run writes nothing | passed (synthetic) | dry run counted 1814 and wrote 0; stopped after 400, resumed for 1414; a second run found 0 to do. |
| MissionSource lists missions (v4 opportunities + running experiments) | passed (synthetic) | 0 mission(s) on the synthetic world, as expected before v4 Phase 4 (no approved opportunity, no running experiment). Hand-computed fixtures: packages/infra/src/__tests__/missions.test.ts. |
| Every mission-sector SIC code is on the Companies House condensed list | passed | Dental: 86230 Dental practice activities · Joinery: 16230 Manufacture of other builders' carpentry and joinery; 43320 Joinery installation · Plumbing: 43220 Plumbing, heat and air-conditioning installation · Electrical: 43210 Electrical installation · Cafes: 56102 Unlicenced restaurants and cafes · Accountants: 69201 Accounting and auditing activities; 69202 Bookkeeping activities; 69203 Tax consultancy. Missing: none. List: 731 codes, retrieved 2026-11-30. |
| Migrations facts 0006 + telemetry 0005 apply and reverse; storage reads | passed (synthetic) | packages/storage/src/__tests__/os.test.ts: 4/4 tests passed |
| Placement: every table in one store, no cross-store SQL or foreign key | passed (synthetic) | packages/storage/src/__tests__/placement.test.ts: 22/22 tests passed |
| Config: sectors, places, steps, tokens (contrast, status cues, 11 px floor) | passed (synthetic) | packages/config/src/os.test.ts: 18/18 tests passed |
| Contracts: agent actions (2–3 structured reasons at end) and the mission block | passed (synthetic) | packages/contracts/src/__tests__/missions.test.ts: 7/7 tests passed |
| Mission read model on hand-computed fixtures; the live-feed writer's rules | passed (synthetic) | packages/infra/src/__tests__/missions.test.ts: 9/9 tests passed |
| Sector/place classifier and backfill | passed (synthetic) | packages/verification/src/__tests__/sector-place.test.ts: 2/2 tests passed |
| agent_actions written at node start and end by a real graph run (no duplicates on re-delivery) | passed (synthetic) | apps/api/src/run-state.test.ts: 1/1 tests passed |
| /api/live (SSE, Last-Event-ID) and /api/live/recent; forced-failure hook off on the Worker | passed (synthetic) | apps/api/src/live.test.ts: 6/6 tests passed |
| Generated CSS and TS tokens are fresh | passed (synthetic) | tests/os-tokens.test.ts: 1/1 tests passed |
| Approvals: os/ writes only to decide or the engine switches; routing; pill | passed (synthetic) | tests/os-approvals.test.ts: 7/7 tests passed |
| Browser at 390 px: shell, seeded/empty/simulated-off, live, fallback, forced failure, reduced motion, routes, empty states, manifest, confirms, decisions path | passed (synthetic) | tests/os-shell.test.ts: 19/19 tests passed |
| No sideways scroll on any page at 390 and 1440 px (seeded and empty) | passed (synthetic) | tests/mobile-layout.test.ts: 19/19 tests passed |
| Home-screen install on Archie's iPhone behind Cloudflare Access | live pending | Manifest, icons and apple-mobile-web-app tags are served and tested; the manifest link sends the Access cookie (crossorigin=use-credentials). Only Archie's device behind Access can confirm the installed icon. |
| Sector/place backfill on production data | live pending | Runs as the one-off Worker job Archie approves from a decision card (v4 Phase 2 decision; built at the start of v4 Phase 3). Locally: pnpm backfill:sector-place. |

Synthetic world (fake Companies House files through the normal pipeline, fake model) and fixtures. Dry-run throughout; nothing sent, charged or deployed.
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
