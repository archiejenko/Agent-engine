# Departments step 1: deploy and post-deploy checks

Written 2026-12-15. Work down the list in order. Every SQL command runs on the laptop from the repo folder:

```bash
pnpm --filter @ae/api exec wrangler d1 execute <DATABASE> --remote --command "<SQL>"
```

`<DATABASE>` is `agent-engine` (core) or `agent-engine-telemetry`, as given for each check. If a check
fails, stop and send the Claude session the check number, the command and its full output.

## Before: baseline read from production (2026-12-15, about 15:36 UTC, read-only)

- The Worker `agent-engine` was last deployed on **2026-11-27**. Nothing merged since then is live.
- Migrations applied: **core 30** (last `0030_effect_args.sql`), **facts 3**, **telemetry 3**.
- `events`, `dept_runs` and `timers` don't exist yet.
- `runtime_status` (telemetry) has 6 rows: `cron`, `change_feed`, `tick`, `poll_fallback`,
  `decisions` and `queue_consumer`, all beating. There's no `inbox:outbound`.

So this deploy ships **everything merged since 2026-11-27**, not just step 1: core 0031–0055 (25
migrations), facts 0004–0010 (7) and telemetry 0004–0006 (3). That's the same deploy as
`docs/runbooks/outbound-go-live.md` section A, plus steps 0054 and 0055.

## Before you deploy

1. Follow `outbound-go-live.md` **A1–A3** first:
   - A2 notes the Time Travel restore points;
   - A3 fills the Secrets Store IDs into `apps/api/wrangler.jsonc`. **Deploy refuses until A3 is done.**
2. Merge the step 1 PR into `main`.
3. GitHub → **Actions** → **Deploy** → **Run workflow** → branch **`main`** → **Run workflow**.
4. Pass: a green tick. The log shows `ok Secrets Store`, then the rehearsal table "core migrations 30 →
   55", then `migrations apply` listing core 0031–0055, facts 0004–0010 and telemetry 0004–0006.

## After the deploy

1. **Migration counts.** Log in and open https://engine.ejtech.co.uk/api/health.
   - Pass: `"databases": { "core": 55, "facts": 10, "telemetry": 6 }`.
2. **Tables exist** (`agent-engine`):
   ```sql
   SELECT name FROM sqlite_master WHERE type='table' AND name IN ('events','dept_runs','dept_run_steps','timers') ORDER BY name;
   ```
   - Pass: 4 rows.
3. **The cron runs the departments job** (`agent-engine-telemetry`, wait 6 minutes after the deploy):
   ```sql
   SELECT name, at, detail FROM runtime_status WHERE name IN ('cron','inbox:outbound');
   ```
   - Pass: two rows. Both `at` times are within the last 6 minutes. The `inbox:outbound` detail contains
     `"ran":false` and `"reason":"idle"`. The `cron` detail lists `"departments"` in its jobs.
   - Also check: Workers & Pages → `agent-engine` → **Durable Objects** shows the `DepartmentInbox`
     class with one object.
4. **Nothing is set aside** (`agent-engine`):
   ```sql
   SELECT status, COUNT(*) n FROM events GROUP BY status;
   ```
   - Pass: no rows, or only `done`. Any `failed` row: send it.
5. **Smoke test: insert one harmless follow-up** (`agent-engine`):
   ```sql
   INSERT INTO timers (timer_id,department,kind,reason,due_at,status,created_by,created_at,updated_at) VALUES ('fu_smoke','outbound','followup','deploy smoke test',strftime('%Y-%m-%dT%H:%M:%fZ','now'),'pending','archie',strftime('%Y-%m-%dT%H:%M:%fZ','now'),strftime('%Y-%m-%dT%H:%M:%fZ','now'));
   ```
   - Pass: `1 row written`.
6. **The timer fired once** (`agent-engine`, wait 6 minutes):
   ```sql
   SELECT t.status timer, e.kind, e.status event, e.run_id, r.status run FROM timers t LEFT JOIN events e ON e.source='timer' AND e.source_id LIKE 'fu_smoke:%' LEFT JOIN dept_runs r ON r.run_id=e.run_id WHERE t.timer_id='fu_smoke';
   ```
   - Pass: exactly **one** row reading `done | timer_due | done | dr_… | nothing_sent`.
   - Two rows means the timer fired twice; send it.
7. **Clean up the smoke test** (`agent-engine`):
   ```sql
   DELETE FROM events WHERE source='timer' AND source_id LIKE 'fu_smoke:%'; DELETE FROM timers WHERE timer_id='fu_smoke';
   ```
   - Pass: 2 rows written in total.
   - The run itself (`dept_runs`) and its log lines (`dept_run_steps`) stay. The log is append-only by
     design and can't be deleted. Its steps are labelled `timer_due` / "deploy smoke test", so it's clear
     what it was.
8. **First real reply** (whenever one arrives):
   ```sql
   SELECT e.status, r.status run FROM events e JOIN dept_runs r ON r.run_id=e.run_id WHERE e.kind='reply_received' ORDER BY e.received_at DESC LIMIT 3;
   ```
   - Pass: `done | nothing_sent`. The existing replies job still classifies and drafts the reply as before.
9. **Logs.** Workers & Pages → `agent-engine` → **Logs**, last hour, search `inbox outbound`.
   - Pass: no error lines.
