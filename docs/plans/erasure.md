# Plan: erase one person on request

> **Status (2026-12-22): approved and built** on PR #20, with Archie's decisions: keyed hash (HMAC-SHA-256,
> `ERASURE_HASH_KEY`) instead of plain SHA-256; a plain suppressed email is replaced by its hash, never
> removed; domain and company entries kept, none created; non-Companies House claims redacted in place;
> sole-trader names blanked; outside steps ticked on the record; due date on the Hub. Where this plan and
> `docs/decisions.md` (2026-12-22, erasure) differ, the decisions log is what was built.

Written 2026-12-22 for Archie's review. Builds on the data retention job (PR #19, merged as `6be7005`),
which already wipes the same kinds of data on a timer. Erasure does the same wipe now, for one person.

## What it does, in short

1. **You enter who.** Their email address, or their name plus the company. This is on a "Privacy requests"
   screen under Controls on the dashboard.
2. **It shows everything we hold on them**, grouped by where it lives: core, facts and telemetry databases,
   and R2 files. Each item is marked **will be wiped** or **kept**, and every kept item gives its reason.
   Nothing changes at this step.
3. **You confirm.** Your confirmation is a recorded approval (rule 18, `owner_approvals`), the same as any
   other decision. Nothing is wiped by default or by a deadline running out (rule 19).
4. **It wipes, then checks.** It searches again just before wiping, in case new data arrived. It wipes the
   items (R2 files first, then the rows), then runs the search a third time. Only the kept items should be
   left. If anything else is still there, the request stays open and shows what's left.
5. **It leaves one suppression entry**: the hashed email plus the reason, so we never contact them again.
6. **It records the request for your records**: when it came in, the legal due date, when it was done, and
   what was wiped (counts, not content).

## 1. Finding the person

| You enter | How it finds them |
|---|---|
| Email | Lower-case and trim it. Exact match on `contacts.email`, `outbox.recipient`, `mail_messages.from_addr`/`to_addr`, `provider_leads.recipient`, `suppressions.address`. Its SHA-256 matches `provider_leads.recipient_hash` and `audit_log.recipient_hash`. From those matches it follows the links: contact ids → touches → tasks, replies → mail, provider leads → webhook events. |
| Name + company | Find the company: by Companies House number, or by name through `businesses` and `entities` (a list to pick from if more than one matches). Then find contacts at that company whose normalised name matches. Then follow their emails as in the row above. Officers and PSCs with that name at that company are shown as **kept** (section 5). |

Free-text places that can mention a person get a text search for the email and the name. The search is
limited to rows linked to that company or that contact wherever a link exists (to avoid matching every
"John Smith"). The free-text places are: `decisions.summary`/`context`, `tickets.summary`, `ticket_events.body`,
`alerts.message`, `digests.body`, `dept_run_steps.body`, `workflow_instances.output`, `idea_thread.text`,
`owner_approvals.note`, `approvals.item_shown`/`edited_text`/`comment`, `dead_letters.body`,
`run_log.output`, `briefs.body`, `demo_pages.html`, `note_versions.body`, `letters.address`, and the bodies
of `source_fetches`.

**R2:** large bodies are files in R2 that rows point to. The search opens only the files of rows already
linked to the person or the company, because reading every file would be slow and costly. A "deep scan"
button reads every body file for that company. Limit: a mention in a file that isn't linked to the person
or company can't be found. The results page says so.

**Graph run state** (the `RunState` Durable Objects): searched for runs whose task is linked to the company.

## 2. What is wiped

The same columns the retention job clears (`packages/storage/src/retention.ts`), but only the person's rows,
with no waiting period, plus the places retention doesn't cover:

| Where | What goes |
|---|---|
| facts `contacts` | email, name, title, all verification fields (the row stays, emptied, so the touches still add up) |
| facts `source_fetches` (people finder, verifier, local business) + R2 | the request and body for this person's lookups |
| core `outbox`, `mail_messages` + R2 | addresses, subject, body |
| core `provider_leads` | recipient, recipient hash, stats id |
| core `webhook_events` | payload |
| core `approvals` | what was shown, edits, comments |
| core `letters` + R2 | the PDF, and the address lines (letters are posted to the company, but the first line can be the person's name) |
| core `demo_pages` + R2 | only if the page names the person: their name is replaced with "[removed]" |
| facts `briefs` + R2 | briefs for the company that name the person: deleted (they're rebuilt from facts if needed) |
| telemetry `run_log` + R2, `dead_letters` | bodies |
| core free-text places (section 1) | each match is shown to you. On confirmation, the person's name and email in that text are replaced with "[removed]". The row stays. |
| `RunState` Durable Objects | node outputs for the linked runs |
| Smartlead | the lead is deleted at Smartlead through the tool registry. This is an external action, so it stays simulated while dry-run is on (rule 9). While nothing real has been sent, Smartlead holds nothing, and the record says so. |

**Approval rows stay.** An `owner_approvals` row is the record of your decision; only text in its `note`
that names the person is replaced. Outcomes and ledger rows stay (they hold ids and amounts, not people).

## 3. The suppression entry

- **Today** suppressions store the plain address (plus its domain and company). The list only grows; a
  guard and a test stop anything from removing an entry (rule 14).
- **For erasure**: one entry `sha256:<hash of the lower-cased email>`, reason `erasure:<request id>`. The send
  check (`suppressionKeys`) also computes that hash for every recipient, so the entry blocks them without
  storing the address. For a name-only request (no email known), the entry is
  `person:<sha256 of company id + normalised name>`. The send check computes it for named contacts.
- **Stop re-collecting, not just re-sending.** The same check runs when a contact is saved, so the people
  finder can't re-add them. A hit is dropped and counted, never stored.
- **The hash is SHA-256**, the same as `audit_log.recipient_hash` today. Anyone who already has the address
  could check whether it's on our list, but nobody can read addresses from the list. The ICO's guidance is
  to keep just enough to make sure you don't contact someone again; a hash is the smallest form of that.
  (Worth confirming with whoever reviews the notices.) The alternative is a keyed
  hash (HMAC) with a secret key: stronger, but it needs a new key and a change to rule 20's key handling.
  I'd start with plain SHA-256.
- **Decision needed: converting an existing plain entry.** If they objected earlier, their plain address is
  already on the list. Erasure would add the hashed entry, then remove the plain one. That's the only removal
  ever allowed. It goes through one guarded function, needs your recorded approval, and needs a change to the
  "list only grows" test. That's a safety-layer change (rule 14), so it's your call.
- **Decision needed: domain and company entries.** An objection also suppresses the person's domain and
  company. Those aren't the person's own data, so they could stay as they are. I'd keep them, so the
  company isn't approached again through a colleague. Say if you'd rather erasure only suppress the person.

## 4. The record (for your records)

A new core table, `erasure_requests`:

- `request_id`, `received_at`, `channel` (reply, email to you, other), `due_at` (one month after receipt:
  the UK GDPR deadline, which can be extended by two more months for complex requests; the screen shows the
  days left)
- `email_sha256` and/or `person_key`: hashes only, never the plain address or name
- `identity_checked` (yes/no and how, e.g. "asked from the same address")
- `approval_id` (your confirmation), `completed_at`, `counts` (rows wiped per table, R2 files deleted),
  `kept` (each kept category and its reason), `outside_steps` (below, each ticked by you with a date)
- `note`: free text for you. The screen warns you not to type the person's name in it.

**Outside steps the engine can't do**, listed on the record for you to tick:
- the real mailbox (where replies land): delete the thread there
- your laptop's Companies House response cache (`data/`, from the hand-run imports; see section 5)
- AI providers (Anthropic, Google): drafts sent to them are kept only for their stated retention period,
  and we have no tool to delete them early. The record notes this, and the notice already names them.

**Restores.** D1 Time Travel keeps up to 30 days of history, so an erased person stays recoverable there
until it ages out. If a database is ever restored to a point before an erasure, the erasure must be run
again. The restore runbook gains a step: re-apply every `erasure_requests` row completed after the restore
point. This matters now: the 2026-12-17 restore points still exist (and won't be used without your approval).

## 5. Companies House facts it can't remove

Your rule (2026-12-22): Companies House claims and verified facts are never wiped. For one person that
means these stay, with their history (`claims`, `claim_observations`, `verified_facts`,
`verified_fact_versions`):

- **Officers** (`officers_active`, `officer_appointments`): full name, role, appointed and resigned dates,
  and month and year of birth.
- **People with significant control** (`psc_active`, `psc_history`): name, kind, natures of control,
  notified and ceased dates.
- **Registered office address** (`registered_office_address`). For a small company this is sometimes the
  director's home. It's still the company's public address on the register.
- **Company name**, if the company is named after them.
- Filings and charges hold dates and types only, no names.

What we don't store from the register: nationality, occupation, country of residence or correspondence
address. The mapper drops them. The one place they might be is the raw response cache on your laptop from
hand-run imports (`data/`), which isn't on Cloudflare. I'd add a step to delete the cached responses for
that company there (they can be fetched again), which is on the record's outside steps.

**Other claims that aren't from Companies House** (decision needed). `contact_email` claims (from websites)
and website claims whose evidence text quotes the person are claims too, and claims are append-only (rule 8:
same inputs, same outputs). For an erasure I'd allow one exception: replace the value and evidence of those
non-Companies House claims with "[erased]", record it in a new `claim_redactions` table (claim id, request
id, date), and recompute the affected facts. Reproducibility then holds for everything except the redacted
claims, and the record says which. Companies House claims are never redacted.

**Sole traders** (decision needed). Businesses from local listings (`bz:` ids) can carry a person's name as
the business name. We don't email sole traders, but we may hold them. I'd replace the business name with
"[erased]" for a non-Companies House business when the request matches it.

## 6. How the notice page should explain it

Add to "Your other rights" in `docs/legal/article14-notice.md` (and the privacy notice), replacing the
single sentence about deletion:

> **Deleting your data.** Ask us at `[FILL IN]` and we'll delete what we hold about you within one month:
> the email address we found, our checks on it, what we sent you and any reply, and our notes. We'll
> confirm when it's done.
>
> **What we keep, and why.**
> - **A one-way code made from your email address, so we never contact you again.** We can't turn it back
>   into your address. Without it we couldn't recognise your address if it turned up again.
> - **What the public Companies House register says about you as a director or person with significant
>   control** (your name, role, dates of appointment, and month and year of birth). This is a public record
>   that we copy. Deleting our copy wouldn't remove it from the register, and we use it to check facts
>   about companies, not to contact you. You can ask Companies House about your register information,
>   including restricting your home address: gov.uk/government/organisations/companies-house.
> - `[If you were a customer:]` invoices and payment records, for six years, because the law requires us to
>   keep accounting records.
>
> Backups of our database are kept for up to 30 days, after which the deleted data is gone from them too.

The LIA (`docs/legal/lia.md`) gains one line under safeguards: erasure requests are handled through the
dashboard, with the deadline tracked, and the hashed suppression entry is the only thing kept about the
person outside the public register.

## 7. Where it sits and what it changes

- **Storage**: an `erasure` store in `packages/storage` with fixed SQL per target, one database at a time.
  Contacts live in facts and touches in core, so links between them are followed in code, as the retention
  job does. Batches stay inside one database (`placement.ts`).
- **Job**: `packages/infra/src/erasure.ts`: `findPerson` (read only), `erasePerson` (after approval; re-search,
  wipe, verify). The wipe runs as a Workflow step chain, so a crash resumes where it stopped. Each step is
  safe to run twice.
- **Dashboard**: one screen under Controls. UI Phases 4–7 are frozen until the first 50 real sends; this is
  a compliance screen, not a new feature for those phases, but it needs your go-ahead.
- **Safety layer (rule 14)**: the suppression change (hash key, contact-save check, and, if you approve,
  plain-to-hash conversion) touches `packages/guardrails`, CODEOWNERS covers it, and the new files join
  CODEOWNERS.
- **Migrations**: `erasure_requests` (core), `claim_redactions` (facts, only if you approve redaction).

## 8. Tests

- Suppressions: an erased email is blocked at send and at contact save; a name-only request blocks a
  re-found contact with that name at that company; no plain address is stored by an erasure.
- Companies House claims and verified facts are byte-for-byte unchanged after an erasure, and no statement
  in the erasure store names those tables (except the redaction path, which refuses any Companies House
  claim).
- Search: finds the person in each table and R2, doesn't match another person with the same name at
  another company, and marks kept items with their reason.
- Wipe: every wiped place is empty afterwards, R2 files are gone, re-running changes nothing, and a crash
  midway resumes.
- Approval: nothing changes without your recorded approval; a defaulted or expired card wipes nothing.
- Record: received, due and completed dates are set; the record holds no plain email or name.
- Smartlead: deletion goes through the tool registry and is simulated while dry-run is on.

## Needs your decision before building

1. Allow the one exception to "suppressions only grow": replace a plain entry with its hashed form on
   erasure (section 3).
2. Keep the domain and company suppression entries after an erasure, or suppress the person only
   (section 3).
3. Plain SHA-256 for the suppression hash (my suggestion) or a keyed hash (section 3).
4. Redact non-Companies House claims that name the person, with a `claim_redactions` record (section 5).
5. Erase the business name of a matched sole trader (section 5).
6. Build the screen now despite the UI freeze (section 7).
