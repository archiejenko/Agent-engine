# Outbound go-live: one checklist (Archie)

Written 2026-12-12; updated the same day with your decisions on the gaps (guards between the first load
and mapping, Controls → Sources, Secrets Store). Do the sections **in order: A → B → C → D**. Each ends
with a **STOP**: check what it says before you go on. If anything doesn't match, stop and send the output
to a Claude session.

**About "main".** The trunk is `main` (2026-12-15). Until 2026-12-15 the default branch was the
session branch `main`; older reports that name it mean today's `main`.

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

**The guards that keep the first load and mapping apart** (built 2026-12-12):
- `pnpm prod:first-load load` refuses unless the **global switch and `market_map`'s own switch are both
  ON**. It checks at the start and again before every chunk.
- When the load starts, it writes a lock in the core database. The lock is cleared only once every count
  is verified.
- While the lock exists, mapping refuses to run and writes nothing, **even with every switch off**.
- A load that stops part-way keeps the lock until a rerun finishes.

---

## A. Deploy (about 45 minutes)

### A1. Log Wrangler in on the laptop (2 minutes, once)

```bash
git fetch origin && git checkout main && git pull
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

Expected: your email and your **account ID** (32 characters, 0–9 and a–f). Note the account ID for A3.
If you have more than one account, run this in the same terminal:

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

### A3. Secrets Store: create the store and token, then fill in the IDs (cutover Stage 1b, ≈ 15 minutes)

The deploy **refuses** until this is done. `pnpm cf:deploy` runs `pnpm check:secrets-store` first. Steps
checked against Cloudflare's Secrets Store docs on 2026-12-12.

1. **Create the store and copy its ID.**
   1. Cloudflare dashboard → your account → **Secrets Store** (left sidebar, under Storage or Security,
      depending on the dashboard layout).
   2. Opening the page creates your account's store if there isn't one yet; there's one store per
      account.
   3. Copy the **Store ID** shown on that page (32 characters).
2. **Create a token that can only write Secrets Store.**
   1. Dashboard → top right → **My Profile** → **API Tokens** → **Create Token** → **Create Custom
      Token** → **Get started**.
   2. Name: `agent-engine keys page`.
   3. Permissions, one row only: **Account** → **Secrets Store** → **Edit**. Some docs call this
      "Secrets Store Write".
   4. Account Resources: **Include** → your account.
   5. **Continue to summary** → **Create Token** → copy the token. It's shown once.
3. **Give the Worker that token, as a Worker secret.** Paste the token when asked; nothing is printed.

   ```bash
   pnpm --filter @ae/api exec wrangler secret put CF_SECRETS_TOKEN
   ```

   Expected: `✨ Success! Uploaded secret CF_SECRETS_TOKEN`.
4. **Put the two IDs into `apps/api/wrangler.jsonc`, on the PR branch.** Neither is secret.
   1. GitHub → PR #6 → **Files changed** → `apps/api/wrangler.jsonc` → ⋯ → **Edit file**.
   2. Replace these, exactly:

      | Placeholder | Replace with | Where | How many times |
      |---|---|---|---|
      | `PLACEHOLDER_CF_ACCOUNT_ID` | your account ID (A1) | `vars.CF_ACCOUNT_ID` | once |
      | `PLACEHOLDER_SECRETS_STORE_ID` | the Store ID (step 1) | `vars.SECRETS_STORE_ID`, and the `store_id` of each of the three `secrets_store_secrets` entries (`TREG_API_TOKEN`, `NEVERBOUNCE_API_KEY`, `GEMINI_API_KEY`) | 4 times |
   3. **Commit changes** to the PR branch.
5. **Check it on the laptop** (optional; the deploy runs the same check):

   ```bash
   git pull && pnpm check:secrets-store
   ```

   Expected: `ok Secrets Store: account, store and the three key bindings are filled in`.

   With a placeholder left, it prints one `✗` line per problem and "nothing was deployed".

### A4. Merge the PR, then close #5 (2 minutes)

1. GitHub → Pull requests → **"Outbound overhaul: phases 1–7, Phase 8 step 0 and preflight"** (#6).
2. Check its checks are green.
3. **Merge pull request** → **Confirm merge**. It merges into `main`.
4. Then **close PR #5 without merging.** #6 already contains everything in it.

### A5. Run Deploy (5–10 minutes)

1. GitHub → **Actions** → **Deploy** → **Run workflow**.
2. Branch: **`main`**.
3. Press **Run workflow**.

Expected: a green tick. In the **Deploy to Cloudflare** step's log:
- first `ok Secrets Store: …`;
- then the rehearsal table, "core migrations 30 → 47", facts 10, telemetry 6, "foreign-key check:
  0 violations", and that the deploy may go ahead;
- then `wrangler d1 migrations apply` lists:
  - core 0031 to 0047 (17 files);
  - facts 0004 to 0010 (7 files);
  - telemetry 0004 to 0006 (3 files).

If it stops with a Secrets Store error saying a secret doesn't exist, the docs don't say whether a
binding may point at a secret that hasn't been created yet. Create the missing secret, then run Deploy
again:
1. Dashboard → **Secrets Store** → **Create secret**.
2. Name: exactly `TREG_API_TOKEN`, `NEVERBOUNCE_API_KEY` or `GEMINI_API_KEY`.
3. Permission scope: **Workers**.
4. Value: the real key.

If **Check the site is still behind Access** is red, follow `docs/runbooks/deploy.md` at once.

### A6. Check the migration counts and Runtime health (2 minutes)

1. Open https://engine.ejtech.co.uk in a private window, log in, and open
   https://engine.ejtech.co.uk/api/health.

   Expected:

   ```json
   "storage": { "ok": true, "migrations": 47, "databases": { "core": 47, "facts": 10, "telemetry": 6 } }
   ```
2. Open Controls → **Runtime health**. Expected: the loop is running (a recent beat), nothing stuck, and
   no dead-letter items.
3. Open Controls. Expected: "Sending: OFF, dry run" (the global switch is ON).
4. Open Controls → **Sources**. Expected: "MapsData Google Maps business listings (via treg)" shows
   **Not connected**.

> **STOP A.** Check:
> - three bookmarks noted;
> - Secrets Store check ok;
> - Deploy green;
> - health says core 47, facts 10, telemetry 6;
> - Runtime health has nothing stuck;
> - the global switch is ON;
> - treg is "Not connected".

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

The load refuses, changing nothing, unless all of these hold except item 6. It checks the switches,
the keys, the queue, the migrations and the empty tables itself; item 6 is yours.

1. **Global switch ON.** Controls shows "Sending: OFF, dry run".
2. **`market_map`'s own switch ON.** Controls → playbook table → `market_map` → **Stop** → pill
   "Stopped".
3. **Queue paused.** Controls → Task queue → **Pause** → "Task queue: paused".
4. **No Companies House keys in production.** Controls → Keys shows `CH_API_KEY` and `CH_STREAM_KEY` as
   "unset". To double-check:

   ```bash
   pnpm --filter @ae/api exec wrangler secret list
   ```

   Expected: neither `CH_API_KEY` nor `CH_STREAM_KEY` is listed (`CF_SECRETS_TOKEN` will be).
5. **No mapping has run in production** (Map page: no cell mapped). The load refuses a non-empty
   `businesses` table.
6. **Don't press these four buttons** until the comparison is reported:
   - resolve a quarantined match;
   - resolve a conflict;
   - the golden set;
   - resume a paused source.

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

Re-check C1, then run:

```bash
caffeinate -dimsu pnpm prod:first-load load
```

It asks you to **type `agent-engine-facts`**. Then it prints:

```text
lock taken in agent-engine: mapping refuses until this load is verified
```

At the end you should see:

```text
lock cleared: the load is verified
Loaded and verified in <time>: every table matches the local import. Resume the queue (Engine sheet), then tell Claude to run the read-only comparison.
```

If it stops part-way, the lock stays (mapping stays off). Fix the cause it names and run the same
command again: it resumes, never loads a chunk twice, and clears the lock when it verifies.

If either switch is turned off mid-load, it stops before the next chunk with "… is off: both must be
ON during a first load". Turn it back ON and run the same command again.

**Abandoning a load** (only after a Claude session agrees): the lock must then be cleared by hand.

```bash
pnpm --filter @ae/api exec wrangler d1 execute agent-engine --remote --command "DELETE FROM controls WHERE key = 'first_load:in_progress'"
```

### C5. After the load (5 minutes)

1. **Resume the queue:** Controls → Task queue → **Resume**.
2. **Keep the global switch and `market_map`'s switch ON**, keep the CH keys out of production, and
   don't press the four buttons.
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

### D1. TREG_API_TOKEN in Controls → Keys (5 minutes)

1. Open Controls → **Keys** → `TREG_API_TOKEN` → paste the value → **Save**.
2. Expected: "saved, not used yet". This is what the Map page's key check reads, so save it here even if
   you also created it in the Secrets Store dashboard.
3. If it says "list failed" or "update failed", send the message to a Claude session (`docs/runbooks/keys.md`
   → "Unverified until cutover").

### D2. Pin the Maps tools, commit, deploy (≈ 15 minutes)

1. Put the same token in `.dev.vars` on the laptop as `TREG_API_TOKEN=<value>`. The pin script reads it
   from there and never prints it.
2. Pin:

   ```bash
   pnpm integrations:pin treg_maps
   ```

   Expected: the four Maps tools (`maps_scrape_validate`, `maps_scrape_start`, `maps_scrape_status`,
   `maps_scrape_results`) listed with their new schema hashes, written into
   `packages/config/src/integrations.json`.
3. Review and commit:

   ```bash
   git diff packages/config/src/integrations.json
   ```

   Expected: only `schema_sha256` values change, from `null` to a hash.

   ```bash
   git checkout -b pin-treg-maps && git add packages/config/src/integrations.json && git commit -m "Pin the treg Maps tools" && git push -u origin pin-treg-maps
   ```
4. Open a PR into `main`, wait for its checks to go green, and merge it.
5. Run **Deploy** again (A5). Expected: green, with "No migrations to apply".

### D3. Connect `treg_local_business` (2 minutes)

1. Controls → **Sources** → "MapsData Google Maps business listings (via treg)" → **Connect**.
2. Type `treg_local_business` exactly. The button stays grey until it matches.
3. Press **Connect**.
4. Expected: the pill says **Connected**, and an alert "treg_local_business connected by …" is recorded.

Connecting approves no spend. Mapping still needs the key, the pins, the switches and the preflight.

### D3b. Department spend settings: commit, deploy (≈ 15 minutes) (Archie, 2026-12-16)

At level 0 every paid call above `approval_threshold_gbp` waits for you. At £0 that includes every map
cell, treg people search and NeverBounce check. Change two lines in `departments/outbound/spec.md`
(front matter, `spend:`), commit to `main` and run Deploy:

1. `approval_threshold_gbp: 1.50`: a single paid call of up to £1.50 (one map cell at most) goes ahead
   without a card. Anything dearer still waits for you.
2. `daily_spend_gbp: <your number>`: enough for a day of mapping. It can't be more than the global cap
   (£20 a day); the spec is refused if it is. £20 lets mapping use the whole global day.

> **The daily cap is the real spend guard.** The threshold only decides which single calls need a card.
> What stops runaway spend is the daily cap: department, playbook (S2: £20) and global (£20), all checked
> before every call. Raise the threshold only together with a daily cap you're happy to lose in a day.

Expected: the Deploy run is green, Controls → Runtime health shows no errors, and
`departments/outbound/spec.md` on `main` shows the two new numbers.

### D4. Switches, in this order (5 minutes)

1. **Own switch ON** (press **Stop**, pill "Stopped") for all six:
   - `sme_outreach`;
   - `lead_letter`;
   - `claim_site`;
   - `lead_enrich`;
   - `icp_research`;
   - `list_build`.
2. **Unpause the queue** if it's paused: Controls → Task queue → **Resume**.

   > **Hard prerequisite (Archie, 2026-12-16): PR #8 (department policy) is deployed and a dry run shows
   > policy verdicts in the run log.** Check it with `docs/runbooks/dept-step2-deploy.md` (checks 1–5). The
   > dashboard enforces it: until a dry run has recorded a verdict, **Go live (allow sending)** refuses with
   > "PR #8 (department policy) must be deployed…" and the banner stays "Sending: OFF, dry run". Don't work
   > around that message; finish the step 2 checklist first.

3. **Global switch OFF:** **Go live (allow sending)** → "Sending: LIVE".
4. **`market_map` own switch OFF:** it's been ON since C1; press **Turn on** → pill "On".

No Smartlead key is saved, so no email can go out whatever the switches say.

### D5. Approve the S2 card (2 minutes)

Within one scheduled run (a few minutes), **Needs you** shows a **Spend tier** card: "Raise to S2 for
Phase 8". Choose **Raise to S2 for Phase 8**. Expected: `market_map`'s daily cap shows £20 (S2, set to equal the global cap on 2026-12-13); the global cap
stays £20.

### D6. The Map page says "all checks pass"

Open **Map** → Phase 8 panel. Expected:
- **"all checks pass"**;
- 33 cells, budget £49.50;
- UK cells ready in boroughs where the load put Companies House companies, others "waiting for CH data".

If any check is red, it names what's missing. Fix that one; don't change anything else.

> **STOP D.** Mapping starts on the next scheduled run, with at most £1.50 per cell. Watch the Map page
> for the first cell to finish before you leave it running.

---

## Later: before the 100-business sample

Save both on Controls → Keys, the same way as D1:
1. `NEVERBOUNCE_API_KEY` (email checks; it travels in a URL, so it's never logged);
2. `GEMINI_API_KEY` (`icp_research` and `list_build` only).

Their Secrets Store bindings are already in `wrangler.jsonc` (A3). Expected: each shows "saved, not
used yet". Their playbooks stay stopped until you turn them on. Nothing spends from these until a sample
plan is approved.

## Later: before MODEL_LIVE is set (Archie, 2026-12-17)

The Anthropic key is saved in the Secrets Store as **`ANTHROPIC_API`**. The code reads
**`ANTHROPIC_API_KEY`** (`packages/config/src/keys.json`), so it must be re-saved under that exact name
**before `MODEL_LIVE` is set**. Otherwise the live model has no key and every model call fails.

1. Controls → **Keys** → `ANTHROPIC_API_KEY` → paste the key → **Save**. That saves it in the Secrets
   Store under the right name.
2. The Worker reads a key only through a name bound to it: a `secrets_store_secrets` entry in
   `apps/api/wrangler.jsonc`, or a Worker secret. `ANTHROPIC_API_KEY` isn't bound in `wrangler.jsonc`
   today, so also do one of these:
   - add a binding (`"binding"` and `"secret_name"` both `ANTHROPIC_API_KEY`, same `store_id`), commit
     to `main` and deploy; or
   - Workers & Pages → `agent-engine` → **Settings** → **Variables and Secrets** → **Add** → type
     **Secret**, name `ANTHROPIC_API_KEY`.
3. Expected: Controls → Keys shows `ANTHROPIC_API_KEY` as saved. Then delete the old `ANTHROPIC_API`
   from the store; nothing reads it.

Other store secrets nothing reads (as of 2026-12-17): `Brave_Search-API`, `FCA-API`, `RESEND_API`. Each
needs a matching name in `keys.json` and a binding before anything can use it.

---

## Still open (found 2026-12-12; reported, not built)

1. **The origins job isn't covered by the lock.**
   - Every tick it turns new-company signals into `business_origins` rows in the companies database,
     whatever the switches say.
   - In production today there are no such signals (no CH keys, so no change feed), so it writes
     nothing during a load.
   - `business_origins` isn't a table the load fills, so it can't trip the load's counts. It's noted in
     case the CH keys are ever added before a load.
2. **Unverified until A5:** whether Wrangler accepts a Secrets Store binding to a secret that doesn't
   exist yet (see A5's fallback), and the exact dashboard location of Secrets Store in your account's
   layout.
