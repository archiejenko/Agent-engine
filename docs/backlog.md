# Engineering backlog

Things to do that aren't in a phase yet. Each item says why and what "done" looks like. Archie decides
when one becomes work.

| # | Item | Why | Done when | Added |
|---|---|---|---|---|
| 1 | **Migrate test databases once per suite, reset between tests.** The storage contract suite (`packages/storage/src/__tests__/suite.ts`, run on SQLite and on D1 via Miniflare) currently creates three empty databases and applies every migration before *every* test. | It's ≈6 s per test on Miniflare and grows with each migration; under a full parallel run it hit the 10 s default and needed explicit 60 s limits (2026-12-01). | Migrations run once per suite (`beforeAll`). Each test starts from a clean state by deleting rows (or restoring a snapshot), not by re-migrating. A test checks the reset leaves no rows behind. The 60 s limits come back out. Suite time is reported before and after. | 2026-12-01 |
