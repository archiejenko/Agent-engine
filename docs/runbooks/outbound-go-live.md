# Outbound go-live: one checklist (Archie)

Written 2026-12-12. Do the sections **in order**. Each section ends with a **STOP**: check what it
says before you go on. If anything doesn't match, stop and send the output to a Claude session.

**About "main".** This repo has no branch called `main`. Its default branch is
**`claude/nifty-curie-91l1nq`**: every merged PR and every past deploy used it. Wherever the older
runbooks say "main", they mean that branch.

**Where production stands today** (read-only check, 2026-12-12):
- core 30, facts 3 and telemetry 3 migrations applied;
- no Companies House companies;
- no switch has ever been saved, so the global switch is at its default, **ON** (nothing external runs);
- the queue isn't paused.

**What the dashboard words mean.** "Kill switch ON" and "Stopped" mean the same thing.

| You want | Where | Press | You then see |
|---|---|---|---|
| Global switch **ON** | Controls, top banner | **Stop all sending** | "Sending: OFF, dry run" |
| Global switch **OFF** | Controls, top banner | **Go live (allow sending)** | "Sending: LIVE" |
| A playbook's own switch **ON** | Controls → playbook table → its row | **Stop** | Pill "Stopped" |
| A playbook's own switch **OFF** | Controls → playbook table → its row | **Turn on** | Pill "On" |
| Pause the queue | Controls → "Task queue" (or the engine pill → **Pause queue**) | **Pause** | "Task queue: paused" |

**Read "Known gaps" at the end before you start.** Two of them block Section D and one blocks the
"US first" order (E) as written.

---

## A. Deploy (about 20 minutes)

### A1. Log Wrangler in on the laptop (2 minutes, once)

```bash
git fetch origin && git checkout claude/nifty-curie-91l1nq && git pull
```

```bash
pnpm install
```

```bash
pnpm --filter @ae/api exec wrangler login
```

Expected: a browser window opens; approve it.

```bash
pnpm --filter @ae/api exec wrangler whoami
```

Expected: your email and your account id. If you have more than one account, run this in the same
terminal:

```bash
export CLOUDFLARE_ACCOUNT_ID=<your account id>
```

### A2. Note a D1 Time Travel restore point for each database (2 minutes)

Do this **before** you merge or deploy. Each command only reads. Time Travel is always on and free, and
keeps 30 days of history on Workers Paid (checked against Cloudflare's docs on 2026-12-12).

```bash
pnpm --filter @ae/api exec wrangler d1 time-travel info agent-engine
```

```bash
pnpm --filter @ae/api exec wrangler d1 time-travel info agent-engine-facts
```

```bash
pnpm --filter @ae/api exec wrangler d1 time-travel info agent-engine-telemetry
```

Expected for each:

```text
🚧 Time Traveling...
⚠️ The current bookmark is '00000085-0000024c-00004c6d-8e61117bf38d7adb71b934ebbf891683'
⚡️ To restore to this specific bookmark, run:
 `wrangler d1 time-travel restore agent-engine --bookmark=00000085-...`
```

**Copy all three bookmarks and the time** into a note outside the repo (they aren't secret).

**To roll back later, only if a Claude session or you decide to.** This overwrites the database in
place and cancels queries in flight. It asks "OK to proceed?" and prints an undo bookmark.

```bash
pnpm --filter @ae/api exec wrangler d1 time-travel restore agent-engine --bookmark=<bookmark you noted>
```

Use the same command with `agent-engine-facts` or `agent-engine-telemetry` and their own bookmarks.
Roll back the Worker as well (`docs/runbooks/deploy.md` → Rollback), because the new code expects the
new tables.

### A3. Merge the PR (1 minute)

1. GitHub → Pull requests → **"Outbound overhaul: phases 1–7, Phase 8 step 0 and preflight"**.
2. Check that its checks are green.
3. Press **Merge pull request** → **Confirm merge**. It merges into `claude/nifty-curie-91l1nq`.

This also contains PR #5 (`prod:first-load`). Close #5 without merging once this one is merged.

### A4. Run Deploy (5–10 minutes)

1. GitHub → **Actions** → **Deploy** → **Run workflow**.
2. Branch: **`claude/nifty-curie-91l1nq`**.
3. Press **Run workflow**.

Expected: a green tick. In the **Deploy to Cloudflare** step's log:
- the rehearsal table prints "core migrations 30 → 47", facts 9, telemetry 6, and "foreign-key check:
  0 violations", then says the deploy may go ahead;
- `wrangler d1 migrations apply` lists the migrations it applied:
  - core: 0031 to 0047 (17 files);
  - facts: 0004 to 0009 (6 files);
  - telemetry: 0004 to 0006 (3 files).

If **Check the site is still behind Access** is red, follow `docs/runbooks/deploy.md` at once.

### A5. Check the migration counts and Runtime health (2 minutes)

1. Open https://engine.ejtech.co.uk in a private window, log in, and open
   https://engine.ejtech.co.uk/api/health.

   Expected:

   ```json
   "storage": { "ok": true, "migrations": 47, "databases": { "core": 47, "facts": 9, "telemetry": 6 } }
   ```
2. Open Controls → **Runtime health**. Expected: the loop is running (a recent beat), nothing stuck, and
   no dead-letter items.
3. Open Controls. Expected: "Sending: OFF, dry run" (the global switch is ON).

> **STOP A.** Check:
> - three bookmarks noted;
> - Deploy green;
> - health says core 47, facts 9, telemetry 6;
> - Runtime health has nothing stuck;
> - the global switch is ON.

---

## B. Companies House data on the laptop (about 9–10 hours, mostly unattended)

From `docs/runbooks/phase1-ingestion.md`. Every step is safe to stop and run again. On a Mac, start
long commands with `caffeinate -dimsu` so the laptop stays awake.

### B1. Downloads (≈ 30–60 minutes, depending on your connection; several GB)

```bash
caffeinate -dimsu pnpm sources:download
```

Expected: the bulk company file (`BasicCompanyDataAsOneFile-<date>.zip`) and the last 15 monthly
accounts archives (`Accounts_Monthly_Data-*.zip`) in `data/sources/`.

**The ONS postcode file, by hand (≈ 10 minutes).** Its link changes each release.
1. Go to the ONS Open Geography Portal (geoportal.statistics.gov.uk).
2. Search **"ONS Postcode Directory"** (ONSPD) or **"National Statistics Postcode Lookup"** (NSPL).
3. Open the latest release and download the zip.
4. Unzip it and put the **main CSV** in `data/sources/`.
5. Note the release date (for example, August 2026 → `2026-08-01`).

### B2. ingest:universe (≈ 20–40 minutes, no key)

```bash
caffeinate -dimsu pnpm ingest:universe --companies data/sources/BasicCompanyDataAsOneFile-<date>.zip --postcodes data/sources/<ONS file>.csv --ons-date <release date>
```

Expected: the number of Greater Manchester companies, and why each was in or out. Note the `run_id`.

### B3. ingest:accounts (≈ 30–90 minutes, no key)

```bash
caffeinate -dimsu pnpm ingest:accounts data/sources/Accounts_Monthly_Data-*.zip
```

Expected: the 5–100 staff rule applied, with companies that have no staff figure kept and flagged
`staff_unknown`. Note the `run_id`.

### B4. The Companies House API key, in `.dev.vars` only (5 minutes)

1. developer.company-information.service.gov.uk → **Your applications** → create an application →
   create a **REST** API key.
2. Open `.dev.vars` in the repo folder (it's git-ignored) and add one line:

   ```text
   CH_API_KEY=<your key>
   ```

Never paste it into the dashboard, Controls → Keys, Wrangler, a chat or a commit. Production must not
hold it until after Section C.

### B5. ingest:companies: a trial of 50 first (≈ 2–3 minutes)

```bash
pnpm ingest:companies --limit 50
```

Expected: 50 companies fetched, with a `run_id`.

```bash
pnpm gate:phase1
```

Expected: companies ingested and % anchored are printed with no errors. The full gate isn't met yet,
because 50 < 10,000.

> **STOP B5.** Check that the 50 look right (names, numbers, no errors) before the long run.

### B6. ingest:companies, the full run (≈ 7 hours; overnight)

```bash
caffeinate -dimsu pnpm ingest:companies
```

Ctrl+C or a sleep is safe: run the same command again and it carries on.

### B7. gate:phase1 (≈ 1 minute)

```bash
pnpm gate:phase1
```

Expected: **"MET"**. That means ≥ 10,000 companies, 100% anchored, and the asOf and lane tests passed.

**Don't run website ingestion (cutover Stage 4b) before Section C.** It writes to the core database,
which the load refuses.

> **STOP B.** `gate:phase1` says MET. If it doesn't, don't start C.

---

## C. First load into production (rehearsal ≈ 1–2 hours, load ≈ 1–2 hours; neither measured yet)

From `docs/runbooks/first-load.md`.

### C1. Preconditions (5 minutes)

Check every one of these. The load itself checks only the keys, the queue pause, the migrations and that
the companies tables are empty. **It doesn't check the global switch** (see "Known gaps").

1. **Global switch ON.** Controls shows "Sending: OFF, dry run".
2. **Queue paused.** Controls → Task queue → **Pause** → "Task queue: paused".
3. **No Companies House keys in production.** Controls → Keys shows `CH_API_KEY` and `CH_STREAM_KEY` as
   "unset". To double-check:

   ```bash
   pnpm --filter @ae/api exec wrangler secret list
   ```

   Expected: neither `CH_API_KEY` nor `CH_STREAM_KEY` is listed.
4. **Don't press these four buttons** until the comparison is reported:
   - resolve a quarantined match;
   - resolve a conflict;
   - the golden set;
   - resume a paused source.
5. **No mapping has run in production** (Map page: no cell mapped). See gap 3 for why.

### C2. Plan (seconds; touches nothing remote)

```bash
pnpm prod:first-load plan
```

Expected:
- rows, rows written including index writes, and size;
- the cost against the plan's monthly allowances;
- chunks written under `data/first-load/<load id>/`.

The import plan expects about 1.3 million rows, about 4.0 million rows written and about 0.5 GB.

### C3. Rehearse (≈ 1–2 hours)

```bash
caffeinate -dimsu pnpm prod:first-load rehearse
```

What it does:
1. creates `agent-engine-facts-rehearsal-<date-time>`;
2. migrates it, loads every chunk, checks every count and runs the comparison;
3. writes `docs/gates/first-load-rehearsal.md`;
4. deletes the throwaway database. **When Wrangler asks "OK to proceed?", answer `y`.**

If it stops part-way, run the same command again, or `pnpm prod:first-load cleanup` to start over.

> **STOP C3.** Read `docs/gates/first-load-rehearsal.md`. Every table's count must match, and the time,
> size and cost must be what you expect. Send it to a Claude session (or commit it) if you want a second
> look. Go on only when you're happy with the numbers.

### C4. Load (≈ 1–2 hours)

Re-check C1 (global switch ON, queue paused, no CH keys), then run:

```bash
caffeinate -dimsu pnpm prod:first-load load
```

It asks you to **type `agent-engine-facts`**. Expected at the end:

```text
Loaded and verified in <time>: every table matches the local import. Resume the queue (Engine sheet), then tell Claude to run the read-only comparison.
```

If it stops part-way, fix the cause it names and run the same command again. It resumes and never
loads a chunk twice.

### C5. After the load (5 minutes)

1. **Resume the queue:** Controls → Task queue → **Resume**.
2. **Keep the global switch ON**, keep the CH keys out of production, and don't press the four buttons.
3. **Ask a Claude session** for the read-only comparison. It runs:

   ```bash
   pnpm backfill:sector-place --compare-m0 --target production --via http
   ```

   You can run the Wrangler form yourself (also read-only):

   ```bash
   pnpm backfill:sector-place --compare-m0 --target production
   ```

> **STOP C.** Wait for the comparison numbers. Only then add `CH_API_KEY` and `CH_STREAM_KEY` to
> production (if you want them there), and press the four buttons again.

---

## D. Mapping setup (about 30 minutes, plus a deploy)

**Read gaps 1 and 2 first.** As the code stands, D3 has no button, and D1 only counts on the preflight
if the Keys page can save.

### D1. TREG_API_TOKEN in Controls → Keys (5 minutes)

1. Open Controls → **Keys** → `TREG_API_TOKEN` → paste the value → **Save**.
2. Expected: "saved, not used yet".
3. If the page says "saving keys from the dashboard needs CF_ACCOUNT_ID, SECRETS_STORE_ID and
   CF_SECRETS_TOKEN": do the one-off setup in `docs/runbooks/keys.md` first (that's a config commit and a
   deploy), then save again. See gap 2.

### D2. Pin the Maps tools, commit, deploy (≈ 15 minutes)

1. Put the same token in `.dev.vars` on the laptop as `TREG_API_TOKEN=<value>`. The pin script reads it
   from there and never prints it.
2. Pin:

   ```bash
   pnpm integrations:pin treg_maps
   ```

   Expected: the four Maps tools listed with their new schema hashes, written into
   `packages/config/src/integrations.json`.
3. Review and commit:

   ```bash
   git diff packages/config/src/integrations.json
   ```

   Expected: only `schema_sha256` values change, from `null` to a hash.

   ```bash
   git checkout -b pin-treg-maps && git add packages/config/src/integrations.json && git commit -m "Pin the treg Maps tools" && git push -u origin pin-treg-maps
   ```
4. Open a PR into `claude/nifty-curie-91l1nq`, wait for its checks to go green, and merge it.
5. Run **Deploy** again (A4) on `claude/nifty-curie-91l1nq`. Expected: green, with "No migrations to
   apply".

### D3. Connect `treg_local_business` (gap 1)

There's no dashboard button for this, and production's `sources` table has no row for it. **Stop and
ask a Claude session** before doing anything here. Don't edit D1 by hand.

### D4. Switches, in this order (5 minutes)

1. **Own switch ON** (press **Stop**, pill "Stopped") for all six:
   - `sme_outreach`;
   - `lead_letter`;
   - `claim_site`;
   - `lead_enrich`;
   - `icp_research`;
   - `list_build`.
2. **Unpause the queue** if it's paused: Controls → Task queue → **Resume**.
3. **Global switch OFF:** **Go live (allow sending)** → "Sending: LIVE".
4. **`market_map` stays OFF:** its pill says "On" (press nothing).

No Smartlead key is saved, so no email can go out whatever the switches say.

### D5. Approve the S2 card (2 minutes)

Within one scheduled run (a few minutes), **Needs you** shows a **Spend tier** card: "Raise to S2 for
Phase 8". Choose **Raise to S2 for Phase 8**. Expected: `market_map`'s daily cap shows £25; the global cap
stays £20.

### D6. The Map page says "all checks pass"

Open **Map** → Phase 8 panel. Expected:
- **"all checks pass"**;
- 33 cells, budget £49.50;
- UK cells either ready (once Section C is done) or "waiting for CH data".

If any check is red, it names what's missing. Fix that one; don't change anything else.

> **STOP D.** Mapping starts on the next scheduled run, with at most £1.50 per cell. Watch the Map page
> for the first cell to finish before you leave it running.

---

## E. Alternative order: "US first"

**Order:** A → D → hand-over 1 → B → C → hand-over 2.

During D only the **12 US cells** can map, because the UK ones wait for CH data.

**Blocked as the code stands (gap 3).** US mapping writes US businesses into `businesses` in
`agent-engine-facts`. The first load then refuses at C4 with "the target isn't empty (businesses N…)".
Don't start this order until that's resolved.

### Hand-over 1: after D, before B and C

| Switch | Before | After | How |
|---|---|---|---|
| Global switch | OFF ("Sending: LIVE") | **ON** | **Stop all sending** → "Sending: OFF, dry run" |
| Queue | running | **paused** | Controls → Task queue → **Pause** |
| `market_map` own switch | OFF | OFF (unchanged) | — |
| The six other own switches | ON | ON (unchanged) | — |
| S2 tier | S2 | S2 (unchanged; reverts at End Phase 8 or after 30 days) | — |

Don't press **End Phase 8**. It would close mapping until a newly approved plan exists.

Then do B and C as written. C1 asks for the global switch ON and the queue paused, which is already true.
C5 resumes the queue after the load.

### Hand-over 2: after C's comparison is reported

| Switch | Before | After | How |
|---|---|---|---|
| Queue | running (C5 resumed it) | running | — |
| The six other own switches | ON | ON (check each still says "Stopped") | — |
| `market_map` own switch | OFF | OFF | — |
| Global switch | ON | **OFF** | **Go live (allow sending)** → "Sending: LIVE" |

Expected: the Map page says "all checks pass", and the UK cells move from "waiting for CH data" to ready.

---

## F. Before the 100-business sample (later; not needed for mapping)

Save both on Controls → Keys, the same way as D1:
1. `NEVERBOUNCE_API_KEY` (email checks; it travels in a URL, so it's never logged);
2. `GEMINI_API_KEY` (`icp_research` and `list_build` only).

Expected: each shows "saved, not used yet". Their playbooks stay stopped until you turn them on.

> **STOP F.** Nothing spends from these until a sample plan is approved.

---

## Known gaps (found in the code on 2026-12-12; reported, not fixed)

1. **No way to connect a source in production.**
   - The preflight requires `treg_local_business` to be connected.
   - The only code that connects a source is the source registry's `connect`, and nothing in the API or
     dashboard calls it.
   - Production's `sources` table will also be empty after the deploy: nothing outside a gate syncs it
     from `sources.json`.
   - So D3 can't be done from the dashboard, and the preflight can't pass until this is built.
2. **Saving a key needs Secrets Store set up.**
   - The preflight reads the key registry row that a Keys-page save writes.
   - `apps/api/wrangler.jsonc` has no `CF_ACCOUNT_ID`, `SECRETS_STORE_ID` or `secrets_store_secrets`
     yet, so the Keys page will refuse to save.
   - A plain `wrangler secret put TREG_API_TOKEN` would make the tool work and the Keys page show
     "set", but the preflight would still say "not saved".
3. **US-first conflicts with the first load.**
   - Mapping writes to `businesses` (and to `contacts`, `signals`, `business_origins`, `cell_members`
     and `quarantined_matches`) in the same database the first load fills.
   - The local import fills `businesses` too, so the load refuses a non-empty `businesses` table.
4. **The first load doesn't check the global switch.**
   - It refuses on CH keys, migrations, an unpaused queue and non-empty tables only.
   - Pausing the queue doesn't stop mapping: `map_cells` is a scheduled job, not a queued task.
   - What stops mapping is the global switch or `market_map`'s own switch (both checked by the job and
     by each cell), plus the preflight.
   - If mapping wrote during a load, the load would notice a count mismatch and stop ("counts match
     neither before nor after"). That is detected afterwards, not prevented.
