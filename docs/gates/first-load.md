# Phase first load (prod:first-load) gate report

Generated 2026-12-04T15:43:23.654Z on SYNTHETIC data with fake external systems.

| Criterion | Status | Evidence |
|---|---|---|
| Fixtures: measure → one-line chunks under 100 KB → load into a local D1 → exact counts → M0 comparison read-only; resume after a stop (no chunk twice); retry after a failed chunk; stop on an unexplained partial load; refusals (queue running, target not empty, migrations behind, a Companies House key set in production); a key appearing mid-load stops it before the next chunk and the rerun resumes; read-only connections refuse writes | passed (synthetic) | tests/first-load.test.ts: 15/15 tests passed |
| Placement: every SQL string in packages/storage touches one store | passed (synthetic) | packages/storage/src/__tests__/placement.test.ts: 22/22 tests passed |
| Architecture: no D1 access outside packages/storage | passed (synthetic) | tests/architecture.test.ts: 17/17 tests passed |
| Sector/place at ingest and the M0 comparison | passed (synthetic) | packages/verification/src/__tests__/sector-place.test.ts: 8/8 tests passed |
| Remote rehearsal: throwaway D1 created → migrated → loaded → counts verified → compared → deleted; time and cost reported | live pending | Archie, from his laptop, after the local import: `pnpm prod:first-load rehearse` writes docs/gates/first-load-rehearsal.md (runbook docs/runbooks/first-load.md). |
| Production first load: refusals pass, typed confirmation, load, counts verified | live pending | Archie: `pnpm prod:first-load load`, only after the rehearsal report is approved. |
| Post-load comparison with M0, read-only against production | live pending | Claude: `pnpm backfill:sector-place --compare-m0 --target production --via http` (SELECT only). Checked against today's empty production on 2026-12-02: 0 companies, 0 changes. |

Fixtures: a 400-row synthetic import (fake Companies House files through the normal pipeline) loaded into a local D1 (Miniflare, Cloudflare's own D1 code). Nothing remote was written.
