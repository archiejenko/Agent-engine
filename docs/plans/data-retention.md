# Plan: data retention job

**Status (2026-12-22): approved and built** with Archie's decision that Companies House facts (claims and
verified facts, directors' names included) are never wiped, and suppressions are kept forever. Built:
`packages/config/src/retention.json`, `packages/infra/src/retention.ts`, `packages/storage/src/retention.ts`.
The first real run waits for the `data_retention` decision card; until then each day is a dry run.
Where the build differs from this plan, the code and `docs/decisions.md` (2026-12-22) are right.

Written 2026-12-22 for Archie's review. **Every period below is ASSUMED** (rule 23): my suggestion, not a
legal view. The LIA draft (`docs/legal/lia.md`) and the notices must say the same periods once you pick them.

## Why

Nothing deletes personal data today. `sources.json` records `retain_days: 365` for the people finder,
email verifier and local-business sources, but no job acts on it, and claims are append-only.

## What it would do

1. **Config, not code**: a new `packages/config/src/retention.json` (Zod-validated), one entry per table:
   `{ table, db, age_from, keep_days, action: "delete" | "anonymise", columns }`. CODEOWNERS covers it
   (`packages/config/src/*.json`).
2. **One daily job** (`retention_sweep`), queued by the existing 5-minute cron once a day (03:00 UTC). It works
   per database (core, facts, telemetry: no cross-database queries, `placement.ts`), in batches of 500 rows,
   and writes one run record per table: run id, rows touched, oldest row left.
3. **Anonymise, don't break the maths**: personal columns are set to NULL (or a fixed "[removed]"), and keys,
   business ids, dates, statuses and outcome rows stay. Lead scores, hit rates and the ledger keep working.
   Synthetic and holdout rows get the same treatment.
4. **Suppressions are kept for good**: `suppressions` (address, reason, source) is never touched, and the job
   refuses to run if a config entry names it. That's how an opt-out stays an opt-out after everything else is
   gone.
5. **First run is a decision**: the job counts what it would change and opens one card on Needs you (safe default:
   change nothing). After your approval it runs on its own; a later count far above normal opens a card again.
6. **Tests**: suppression untouched; a contact past its period is anonymised and its touches survive; the
   90-day cooldown and the "never contacted before" check still hold after anonymising; batches resume after a
   crash; a run is recorded.

## Tables affected and suggested periods (all ASSUMED)

| Database | Table | Personal data | Counted from | Suggested | Action |
|---|---|---|---|---|---|
| facts | `contacts` (named person) | name, title, email | last touch; created if never contacted | 12 months if never contacted, 24 months after the last touch | anonymise name, title, email |
| facts | `contacts` (role address) | info@-style email | same | 24 months after the last touch | anonymise email |
| facts | `source_fetches` (people finder, verifier, local business) | raw response bodies | `fetched_at` | the source's `retain_days` (365 today) | delete body and body_key (and the R2 object) |
| core | `provider_leads` | recipient, recipient_hash, recipient_domain | last status change | 24 months | anonymise |
| core | `outbox` | recipient, body | `created_at` | 24 months | anonymise recipient; keep only the body hash |
| core | `mail_messages` | from address, reply text | `received_at` | 24 months | anonymise from_addr and body |
| core | `webhook_events` | reply payloads | received | 90 days (only the id is needed to spot replays) | delete payload |
| core | `events` / `workflow_events` | payloads that can carry an address | created | 24 months | delete payload |
| core | `letters` | company address, director name in the PDF | posted | 12 months after posting | delete PDF; keep status |
| core | `dead_letters` | job bodies | created | 30 days | delete |
| telemetry | `run_log` | draft bodies | created | 12 months | delete body |
| telemetry | `audit_log` | recipient_hash | created | keep 6 years as evidence each send was lawful (your call) | keep |
| core | `site_claims`, `customers` | paying customers' emails | end of contract | 6 years (accounting records) | out of scope here: customers, not leads |
| core | `suppressions` | opted-out addresses | — | **for good** | never touched |

## Needs your decision before building

- **Director names in claims.** Officers come from Companies House as claims (`officers_active`), which are
  append-only by rule (reproducibility, rule 8). They're public register data, but an erasure request would
  need a redaction path that changes rule 8 for person fields. Choose: (a) keep CH officer claims (public data)
  and only anonymise our own contact rows, or (b) add a "redacted" claim value for person fields.
- **The periods themselves**, and whether "24 months after the last touch" should be shorter (12 months) for
  people who never replied.
- **Erasure requests** (someone asks to be deleted now): the same job run for one address, plus a suppression
  so they're never re-found. I'd add it with the job.
