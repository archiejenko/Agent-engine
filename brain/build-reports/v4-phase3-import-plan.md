---
type: build-report
date: 2026-12-02
status: approved 2026-12-02 with additions; built (gate docs/gates/first-load.md, fixtures 11/11); remote rehearsal and production load are Archie's (docs/runbooks/first-load.md)
---

# First load of the Companies House import into production (`pnpm prod:first-load`)

**First load only.** This command fills an **empty** production companies database once, from a gated
local import, and refuses anything else. The monthly refresh (a new bulk file each month, changed
SIC codes and offices, dissolved companies) is a **separate design**, not this command.

## Confirmed: a fresh import needs no backfill

- **Companies are written in one place only:** the universe step (`pnpm ingest:universe`, step 1 of
  `docs/runbooks/phase1-ingestion.md`).
- **That step classifies everything it wrote**, in the same step, at sector map **version 2**.
- **Checked on a synthetic import:** 1,335 of 1,335 businesses were at version 2 straight after
  ingest, and a backfill dry run found 0 to do.
- **Production has never held data under the old map.** It's empty today, and map v1 was never
  deployed. The sector/place backfill job is therefore dropped unless the post-load comparison shows
  otherwise (step 6).

## Size, writes and cost

### Measured: a 20,000-row synthetic rehearsal (2026-12-02)

The rehearsal produced 18,061 Greater Manchester companies, of which 10,415 went through the full API
step. "Writes" counts index writes: Cloudflare bills each index update as one extra written row.

| Table | Rows | Indexes | Rows written incl. indexes | Size (table + indexes) |
|---|---:|---:|---:|---:|
| claims | 349,102 | 3 | 1,396,408 | 198.1 MB |
| verified_fact_versions | 320,577 | 3 | 1,282,308 | 154.1 MB |
| verified_facts | 258,087 | 2 | 774,261 | 90.2 MB |
| claim_observations | 349,102 | 0 | 349,102 | 41.4 MB |
| businesses | 18,061 | 4 | 90,305 | 7.1 MB |
| entities | 18,061 | 3 | 72,244 | 4.9 MB |
| universe_members | 18,061 | 1 | 36,122 | 3.3 MB |
| ingest_progress | 10,415 | 1 | 20,830 | 1.9 MB |
| **Total** | **1,341,469** | | **4,021,589** | **501 MB** |

**Per company:**
- every Greater Manchester company: ≈ 11 rows written and 0.85 KB;
- every company in the universe (the API step): ≈ 367 rows written and 47 KB (claims and fact
  history are 95% of the total).
- Core and telemetry databases: nothing written by the import (only migration bookkeeping).

### Estimated: the real import (scaled from the rehearsal)

**Assumptions:**
- 150,000–300,000 Greater Manchester companies in the bulk file. This is a population estimate; the
  real count is printed by `ingest:universe`.
- 10,000–15,000 in the universe (`gate:phase1` targets ≥ 10,000).
- Real API responses may give up to ±50% more or fewer claims per company than the fakes.

| | Low | High | High +50% claims |
|---|---:|---:|---:|
| Rows written incl. index writes | ≈ 5.3 M | ≈ 8.8 M | ≈ 11.5 M |
| Database size | ≈ 0.6 GB | ≈ 1.0 GB | ≈ 1.3 GB |
| SQL to load (measured: ≈ 0.8× the database) | ≈ 0.5 GB | ≈ 0.8 GB | ≈ 1.0 GB |

**Fit against our plan:** Workers Paid (`packages/config/src/infra-prices.json`). Cloudflare's docs,
checked 2026-12-02:

| Limit | Plan | This load (worst case) |
|---|---|---|
| Size per database | 10 GB, can't be raised | ≤ 1.3 GB, about 13% |
| Rows written | 50 M a month included, then $1 per M | ≤ 11.5 M |
| Storage | 5 GB a month included across the account, then $0.75 per GB-month | ≤ 1.3 GB |
| File per `d1 execute --file` | 5 GB | load in chunks of ≈ 250 MB |

**Cost:**
- **Expected $0 marginal:** it fits inside the monthly allowances unless other usage that month
  already uses most of the 50 M rows.
- **Worst case if allowances were already used:** about $12 in rows written (≤ 11.5 M at $1/M) plus
  about $1 a month in storage.
- **The gate's throwaway rehearsal writes the same again** (about 23 M in total). That's still inside
  50 M, as long as it's done in the same month and nothing else heavy runs.

**The command prints the exact numbers before writing:** rows, rows written including indexes, size,
and estimated cost from `infra-prices.json`. It then asks for a typed confirmation.

## What it does (you run it from your laptop)

1. **Import locally as today:** `phase1-ingestion.md` steps 1–4, then `pnpm gate:phase1`.
2. **Refuses unless all of these hold:**
   - the local gate passed;
   - production's migrations match this checkout;
   - every production table it fills is **empty** (first load only: entities, businesses, universe,
     claims and observations, facts and fact history, ingest progress, rejections). The one exception
     is `runs`: it's append-only with unique ids, and the live Worker may have written rows before the
     load, so counts are checked against the baseline taken when the load starts;
   - **the queue is paused** (engine sheet → Pause queue), so no scheduled job reads half-loaded data;
   - **`CH_API_KEY` and `CH_STREAM_KEY` are unset in production** (Archie, 2026-12-04). The pause
     doesn't stop the polling fallback, the change feed or re-fetches, and those write company data.
     Checked from the Worker's secret names (never values) at the start and again before every
     chunk; a key appearing mid-load stops it before the next chunk, resumably.

   It also lists any core or telemetry rows the import touched, and stops if there are any (none
   expected).
3. **Exports only those tables**, data only, as plain INSERTs. Production's schema comes from its
   migrations, and generated columns are left out.
4. **Loads in chunks** of about 250 MB with `wrangler d1 execute agent-engine-facts --remote --file`.
   - A failed file rolls back (Cloudflare docs), so a chunk is simply retried.
   - A local manifest of finished chunks lets an interrupted load resume. That's the only "not empty"
     case it accepts: the same load, with matching chunk hashes.
5. **Verifies:** row counts per table, local vs production, must match exactly (read-only SELECTs).
6. **Compares:** `pnpm backfill:sector-place --compare-m0 --target production`, read-only. It uses a
   SELECT-only connection in `packages/storage` that can't write (statement check plus test), and
   stops with the four counts.

**Who runs what:**
- **You:** steps 1–5 (the downloads, your Companies House key, `wrangler login`; cloud sessions never
  write production).
- **Me:** step 6 from here, read-only, then I stop.

## The gate (`pnpm gate:first-load`, built and run before production)

Named outside `gate:v4`: v4 phases belong to the integrations session (Archie, 2026-12-02).

1. **On fixtures:**
   - export → load → count round trip into a local D1 (Miniflare);
   - each refusal case: target not empty, local gate failed, migrations behind, queue running;
   - an interrupted load resumes with no duplicates;
   - the read-only connection rejects a write.
2. **A full rehearsal into a throwaway remote D1, before production.** The loader's own
   `--rehearse-remote` mode:
   1. creates `agent-engine-facts-rehearsal-<date>`;
   2. applies the facts migrations;
   3. loads a full-size synthetic import, at the high estimate's company count;
   4. verifies the counts;
   5. runs the comparison;
   6. **deletes the database**, even if a step failed.

   The report records wall time per step, rows written (from D1's own `meta`), the database size, and
   the cost against the allowances.
   - **Who runs it:** you from the laptop, or me from this session through the Cloudflare connection.
     It touches only the throwaway database. **Tell me which.**
3. `pnpm check` green.

**Then you run the real first load, and I stop with the comparison counts.**

## What must happen between the PR #4 merge and the first load

1. **Rename to `main`, merge PR #4, deploy `main`.**
   - The deploy's rehearsal step applies the pending migrations to a copy first, then to production:
     core up to `0034`, facts `0006`, telemetry `0005`.
   - I then check read-only that production's migrations are current and its company tables are empty.
2. **I build `prod:first-load` and its gate** (above), and stop for your approval of the gate,
   including the remote rehearsal's time and cost.
3. **On your laptop:**
   - `git pull` on `main`;
   - the Companies House bulk file and the ONS postcode file (`phase1-ingestion.md` step 1);
   - your Companies House key in `.dev.vars`;
   - `pnpm --filter @ae/api exec wrangler login`.
4. **The local import:** steps 2–4 (about 7 hours for the API step), then `pnpm gate:phase1`.
5. **Pause the queue** (engine sheet), run `pnpm prod:first-load`, then resume the queue.
6. **Hold the other branch's deploy until the load is verified.** If the integrations branch (v4
   Phase 3/4) merges in the meantime, its migrations (core `0035`, `0036`) don't touch these tables.
   - **Its "Run the backfill" card is safe to approve after the load,** not before: before, there's
     nothing to backfill; after, it fills only what's missing and keeps every sector and place.
