# First load: Companies House into production (your laptop)

**First load only.** This fills the **empty** production companies database once. The monthly
refresh is a separate design. Plan: `brain/build-reports/v4-phase3-import-plan.md`. Gate:
`docs/gates/first-load.md`.

**Order:** local import → **rehearsal into a throwaway database** → you approve its report → the
production load → I run the read-only comparison and stop.

Every long step below is **safe to stop and run again**. If the laptop sleeps or the Wi-Fi drops, run
the same command again and it carries on where it stopped.

---

## 0. Before you start (once)

1. **Prerequisites:**
   - PR #4 merged and `main` deployed (GitHub → Actions → Deploy → Run workflow → branch `main`);
   - Node 22 and pnpm on the laptop.
2. **Get the code:**

   ```bash
   git checkout main && git pull
   ```

   ```bash
   pnpm install
   ```
3. **Log Wrangler in to Cloudflare.** A browser window opens; approve it.

   ```bash
   pnpm --filter @ae/api exec wrangler login
   ```

   If you have more than one Cloudflare account, note your account id (dashboard → Workers & Pages →
   right-hand side), then run this before the commands below, in the same terminal:

   ```bash
   export CLOUDFLARE_ACCOUNT_ID=<your account id>
   ```
4. **Your Companies House API key goes in `.dev.vars`,** as `CH_API_KEY=...` (git-ignored; never paste
   it anywhere else).
5. **Keep the laptop awake for long steps.**
   - **On a Mac**, start each long command with `caffeinate -dimsu`, as below. That stops it sleeping
     while the command runs, lid open and on power.
   - **On Windows**, Settings → System → Power → Screen and sleep → "Never" while plugged in, for the
     duration.
   - If it sleeps anyway, nothing is lost: run the same command again.

## 1. The local import (about 8 hours, mostly unattended)

Follow `docs/runbooks/phase1-ingestion.md` steps 1–4, with `caffeinate` on the long ones.

1. **Download the bulk files** (no key):

   ```bash
   caffeinate -dimsu pnpm sources:download
   ```
2. **The ONS postcode file** is downloaded by hand into `data/sources/` (see the ingestion runbook,
   step 1).
3. **Build the universe** (sector and place are set here, map version 2):

   ```bash
   caffeinate -dimsu pnpm ingest:universe --companies data/sources/BasicCompanyDataAsOneFile-<date>.zip --postcodes data/sources/<ONS file>.csv --ons-date <release date>
   ```
4. **Staff numbers:**

   ```bash
   caffeinate -dimsu pnpm ingest:accounts data/sources/Accounts_Monthly_Data-*.zip
   ```
5. **The Companies House API** (about 7 hours). Ctrl+C or a sleep is safe; the same command
   continues:

   ```bash
   caffeinate -dimsu pnpm ingest:companies
   ```
6. **The gate** must say "MET":

   ```bash
   pnpm gate:phase1
   ```

**Don't run website ingestion (cutover Stage 4b) before the first load.** It records model costs in
the core database, which a first load doesn't carry, so the load would refuse. Do it after.

## 2. Plan (seconds; touches nothing remote)

```bash
pnpm prod:first-load plan
```

It checks the local gate, writes the load as SQL chunks under `data/first-load/<load id>/`, and
prints:
- rows, rows written including index writes, size;
- the cost against the plan's monthly allowances.

Send me that output if you want a second look.

## 3. Rehearsal into a throwaway database (please send me the report)

```bash
caffeinate -dimsu pnpm prod:first-load rehearse
```

What it does:
1. Creates `agent-engine-facts-rehearsal-<date-time>`.
2. Applies the companies-database migrations.
3. Loads every chunk.
4. Checks every table's count against your local import.
5. Runs the comparison with M0.
6. Writes `docs/gates/first-load-rehearsal.md`, with time per step, rows written, database size and
   cost.
7. **Deletes the throwaway database. Wrangler asks "OK to proceed?": answer `y`.**

**If it stops part-way** (sleep, network), its database is kept so it can resume:
- run the same command again to carry on;
- or delete it and start over:

  ```bash
  pnpm prod:first-load cleanup
  ```

**If it fails for any other reason**, it deletes the database itself and says why.

Then send me `docs/gates/first-load-rehearsal.md` (or commit it), and wait for my "go" on the numbers.

## 4. The production load (after you approve the rehearsal report)

1. **Pause the queue:** dashboard → tap the engine pill → **Pause queue** → confirm.
2. **Load:**

   ```bash
   caffeinate -dimsu pnpm prod:first-load load
   ```

   It refuses, changing nothing, if:
   - production is behind this checkout's migrations;
   - the queue isn't paused;
   - any company table already has rows (only `runs` may, since the live Worker writes those).

   Then it asks you to **type `agent-engine-facts`** to confirm, loads chunk by chunk, and checks
   every count. **If it stops part-way, run the same command again:** it resumes, never loads a chunk
   twice, and doesn't ask again.
3. **Resume the queue:** engine pill → **Resume**.
4. **Tell me it's done.** I run the read-only comparison with M0 against production and stop with the
   numbers:

   ```bash
   pnpm backfill:sector-place --compare-m0 --target production --via http
   ```

   You can also run it yourself through Wrangler (also read-only):

   ```bash
   pnpm backfill:sector-place --compare-m0 --target production
   ```

## If something goes wrong

| What you see | What it means | What to do |
|---|---|---|
| "the local import hasn't passed its gate" | `gate:phase1` isn't MET | Finish `ingest:companies`, then re-run `pnpm gate:phase1` |
| "wrote outside the companies database" | Website ingestion (or another step) ran first | Ask me; don't delete anything |
| "counts match neither before nor after" | Something else wrote to the target mid-load | Stop. Leave it as it is and send me the output |
| "belongs to another load" | The local import changed since the load started | Ask me before moving `data/first-load/` aside |
| A chunk keeps failing after 5 retries | Network or Cloudflare trouble | Wait, then run the same command again |
