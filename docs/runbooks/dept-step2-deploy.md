# Departments step 2 (PR #8): deploy and post-deploy checks

Written 2026-12-16. Run this **after** PR #7 is deployed and `dept-step1-deploy.md` passes. Work down
the list in order. Every SQL command runs on the laptop from the repo folder:

```bash
pnpm --filter @ae/api exec wrangler d1 execute <DATABASE> --remote --command "<SQL>"
```

`<DATABASE>` is `agent-engine` (core) for every check here. If a check fails, stop and send the Claude
session the check number, the command and its full output.

## What this deploy changes

- **No migrations.** The counts stay where step 1 left them: core 55, facts 10, telemetry 6.
- **The policy:**
  - every tool call now gets a verdict: proceed, block or defer;
  - the outbound department is at **level 0**, so every send and every paid call over £0 defers to you;
  - `wallet_spend` is always blocked.
- **Dry run:** while the global switch is ON, a defer is written to the run log and the dry run
  carries on.
- **Go live:** **Go live (allow sending)** now refuses until a dry run has recorded a verdict.
  `outbound-go-live.md` D4 and `go-live.md` step 15 name this as a hard prerequisite.
- **New button:** Controls gains **Run policy check (dry run)**, which makes that dry run.

## Before you deploy

1. **Check the global switch.** Controls → top banner must read **"Sending: OFF, dry run"**. If it says
   LIVE, press **Stop all sending** first.
2. **Merge.** Merge PR #8 into `main`.
3. **Deploy.** GitHub → **Actions** → **Deploy** → **Run workflow** → branch **`main`** → **Run
   workflow**.
   - Pass: a green tick. The log shows `migrations apply` with **no new migrations** for core, facts or
     telemetry.

## After the deploy

1. **Migration counts.** Log in and open https://engine.ejtech.co.uk/api/health.
   - Pass: `"databases": { "core": 55, "facts": 10, "telemetry": 6 }`, the same as before.
2. **Go live is refused before the check.** Controls → **Go live (allow sending)**.
   - Pass: a red line starting "PR #8 (department policy) must be deployed…", and the banner still
     reads "Sending: OFF, dry run".
   - If the banner turns LIVE instead, press **Stop all sending** at once and send it.
3. **Run the policy check.** Controls → **Run policy check (dry run)**.
   - Pass: no red line.
4. **The verdict is in the run log** (`agent-engine`):
   ```sql
   SELECT r.timestamp, json_extract(r.tool_calls,'$[0].policy.verdict') verdict, json_extract(r.tool_calls,'$[0].policy.dry_run_continued') dry, json_extract(r.tool_calls,'$[0].policy.rule') rule, t.status, t.synthetic FROM run_log r JOIN tasks t ON t.task_id=r.task_id WHERE r.step_id='policy_probe' ORDER BY r.id DESC LIMIT 1;
   ```
   - Pass: one row reading `… | defer | 1 | <a rule naming publish_external> | cancelled | 1`.
   - `defer` with `dry = 1` means the policy is live and the dry run carried on.
   - The task is a synthetic, already-cancelled placeholder, so nothing will run it.
5. **The go-live marker is set** (`agent-engine`):
   ```sql
   SELECT key, value, updated_by FROM controls WHERE key='policy:dry_run_verdict_seen';
   ```
   - Pass: one row, `updated_by` = `policy probe (dry run)`, and `value` contains `"verdict":"defer"`.
6. **Nothing went out** (`agent-engine`):
   ```sql
   SELECT tool, dry_run, status FROM external_effects WHERE task_id IN (SELECT task_id FROM run_log WHERE step_id='policy_probe');
   ```
   - Pass: rows reading only `policy_probe | 1 | done`.
   - `dry_run = 1` means it was recorded as a simulation (rule 17 records dry runs too). Any row with
     `dry_run = 0`: send it.
7. **Logs.** Workers & Pages → `agent-engine` → **Logs**, last hour, search `policy`.
   - Pass: no error lines.

Leave the global switch **ON**. Switching it off is `outbound-go-live.md` D4 step 3, which now accepts
**Go live**.

## Known limit at level 0 (read before D4)

With the outbound department at level 0 and an approval threshold of £0, **every paid call defers once
sending is live**. That covers each map cell's Maps scrape (up to £1.50), and also the treg people and
NeverBounce lookups.

In step 2, a deferred call is refused. A decision card opening on its own for it comes with the
department handler (step 4). Until then, mapping in D4–D6 stops at the first paid call. The fix is a
decision for Archie (see the step 3 report), not a click here.
