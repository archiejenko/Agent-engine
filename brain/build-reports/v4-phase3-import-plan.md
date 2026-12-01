---
type: build-report
date: 2026-12-01
status: proposal, no code. Waiting for Archie's approval (first step of v4 Phase 3, as reordered)
---

# v4 Phase 3, step 1: getting the Companies House import into production

## What you asked, in order

1. PR #4 (M0 + country-aware) into `main`; you merge it before branch protection goes on.
2. After the merge and a deploy, the production Companies House import.
3. Then `backfill:sector-place --compare-m0`, read-only against production, and stop with the counts.
4. The backfill job only if anything was written under the old map; otherwise it's dropped.

## Confirmed: a fresh import needs no backfill

- **Companies are written in one place only:** the universe step (`pnpm ingest:universe`, step 1 of
  `docs/runbooks/phase1-ingestion.md`). The accounts and API steps never write the company rows.
- **The universe step classifies everything it wrote**, in the same step, with the current map:
  - sector map **version 2**: SIC 2007, and NAICS 2022 for the US;
  - places from the LAD.
- **Checked on a synthetic import:** 1,335 of 1,335 businesses were at map version 2 straight after
  ingest, and a backfill dry run found 0 to do.
- **Production has never had data under the old map.** M0's map v1 was never deployed, and production
  holds no companies today (read-only check, 2026-12-01). So step 4 will drop the backfill job; I'll
  confirm with the step 3 counts first.

## The gap: nothing loads an import into production

The import runs **on your laptop, into a local SQLite file**: the Companies House bulk file, the ONS
postcode file and ~7 hours of API calls with your key. No script copies that into the production D1
databases. So step 2 needs one small new command.

### Proposal: `pnpm import:prod` (you run it, from your laptop)

1. **Import locally as today.** Run the `phase1-ingestion.md` steps 1–4, then `pnpm gate:phase1`. The
   loader refuses to run unless the local gate passed.
2. **Checks before writing:**
   - production's migrations are up to date (the deploy has run);
   - the production tables it will fill are **empty**. If they aren't, it stops, unless you resume a
     load that was interrupted.
3. **Export only what the import wrote:** the facts-store tables (companies, businesses, external IDs,
   universe, runs, claims, facts and their history, ingest progress, rejections), as plain INSERTs.
   - No schema: production's comes from its migrations.
   - Generated columns are left out (the rehearsal already handles this).
   - It also lists any core or telemetry rows the import touched. None are expected; if there are, it
     stops and says which.
4. **Load in chunks** with `wrangler d1 execute agent-engine-facts --remote --file <chunk>.sql`.
   - Cloudflare's docs (checked today): each file is at most 5 GiB, and **a file that fails is rolled
     back, so it's safe to retry**.
   - A local manifest records which chunks are done, so an interrupted load resumes where it stopped.
5. **Verify:** row counts per table, local vs production, must match exactly (read-only SELECTs).
   Otherwise it says which table differs.
6. **Then step 3:** `pnpm backfill:sector-place --compare-m0 --target production`, read-only. It uses
   a SELECT-only database connection over the Cloudflare API (it can't write; a test proves it), lives
   in `packages/storage` like every other database access, and stops with the four counts.

**Who runs what:**
- **You:** steps 1–5. They need the downloads, your Companies House key and `wrangler login`, and
  cloud sessions never write production.
- **Me:** the read-only compare (step 6), from here, through the Cloudflare connection this session
  already has. I can also run it from your laptop if you prefer.

### Rejected alternatives

- **The import scripts write straight to production over HTTP.** That's millions of small writes over
  ~7 hours, with partial-failure states mid-run. Loading a finished, gated local import is simpler and
  safer.
- **Run the import inside the Worker.** The source files are several GB, which the Worker can't handle.

## Tests and gate for this step

- **On fixtures:** an export → load → count round trip (local D1 via Miniflare stands in for
  production).
- **The loader refuses** when the target isn't empty, the local gate failed, or migrations are behind.
- **An interrupted load resumes** without duplicates.
- **The read-only connection can't run a write** (statement check plus test).
- **Gate:** `pnpm gate:v4 --phase 3a` on synthetic data.
- **Then live, on your laptop:** the counts match, and the compare-m0 numbers come to you.

## One thing to settle first

Branch `claude/agent-engine-integrations-plan-ubjrgs` (another session) already contains a **v4 Phase
3 plan** (`3dde7d0`: core nodes, Batch API, evals, Smartlead). This proposal covers only the import
step you put first. Which plan governs the rest of Phase 3, and should that session or this one build
it? Their migration `core 0035` doesn't clash with this branch's `facts 0006` / `telemetry 0005`.
