# Legitimate interests assessment: B2B email to named directors

> **DRAFT for Archie to edit and approve. Not legal advice.** Written by Claude Code on 2026-12-22 from
> what the engine does today (code and config at `main` dac0d27). Every `[FILL IN]` is a fact that isn't
> in the repo. Have it read by someone qualified before you rely on it. When you approve it, give it a
> reference (for example `LIA-2026-01`) and put that in `packages/config/src/send-rules.json` →
> `lia_ref`; until then the engine emails role addresses only (info@, hello@).

| | |
|---|---|
| Controller | EJTECH Ltd, company number `[FILL IN]`, registered office `[FILL IN]` |
| ICO registration number | `[FILL IN]` (fee not yet paid: go-live step s0.ico) |
| Contact for this processing | `[FILL IN]` (an address on ejtech.co.uk you read) |
| Processing assessed | Emailing a named director at their work address, at a UK limited company, to offer website services |
| Lawful basis claimed | UK GDPR Article 6(1)(f), legitimate interests |
| Related rules | PECR regulation 22 does not apply to corporate subscribers; PECR regulation 23 (identify the sender, give a valid contact address) does. See `docs/review/s6-uk-rules.md` |
| Version / date | `[FILL IN]` / `[FILL IN]` |
| Review date | `[FILL IN]` (suggest every 12 months, and whenever a new data source or channel is added) |

## 1. Purpose test: is there a legitimate interest?

**What we want to do.** Offer EJTECH's website design and website care services to small UK companies
whose public data suggests their website could be improved (for example: no website found, an out-of-date
copyright year, a slow or broken page). The engine picks companies, writes one short email and sends it
from Archie's own name.

**Whose interest.** EJTECH's commercial interest in finding customers (direct marketing is named as a
possible legitimate interest in UK GDPR Recital 47). There is also a benefit to the recipient: a specific,
relevant offer they can ignore or stop with one reply.

**Is it lawful and specific?** Yes, provided every message follows PECR and the rules below. The engine
checks each send against the UK compliance pack (`packages/config/src/market-packs.json`, pack `uk`
version 3) before it can leave.

## 2. Necessity test: do we need a named person's data to do this?

**What personal data is used.** Only:

- the director's name, as published on the Companies House register (`contacts_find`: at most 2
  directors, roles `director`, `llp-designated-member`, `llp-member`; `send-rules.json`);
- their work email address on the company's own domain, found by a work-email finder (treg people
  finder) and checked as deliverable (NeverBounce). The source, tool and time it was found are recorded
  with the address (rule `uk.named_person_verified`);
- the email history with that person (what we sent, any reply, opt-out), so we can honour an opt-out
  and avoid repeat contact.

**What is not used.** No home addresses, no personal email (free-mail domains such as gmail.com are
blocked: rule `uk.free_mail`), no phone numbers (phone outreach is out of scope), no social profiles, no
tracking pixels or link tracking (open and click tracking must be off; the engine refuses a campaign
that has either on), no profiling beyond the company-level score. The Companies House officer data the
engine holds (appointment dates, month and year of birth) is used to verify the company, and the
writing rules forbid mentioning director or ownership changes in any message (`outreach.copy_rules` in
`infra.json`).

**Is there a less intrusive way?** The engine already prefers it: by default it writes to a role
address (info@, hello@) on the company's own domain, which is not personal data in most cases. A named
director is only emailed when all of these hold (rule `uk.named_switch`, decision D11): this LIA has a
reference in `lia_ref`, the Article 14 notice page is set and answers, the company is a Companies
House-matched limited company, and the address is verified. Why named contact is still needed:
`[FILL IN: your reason, for example role inboxes at small firms are often unread or filtered, and the
director is the person who decides on the website]`.

**Data minimisation.** Field lists are fixed in config (`ALLOWED_EXTRACT_FIELDS` in
`packages/verification/src/sources/website/prompts.ts`: company number, trading postcode, role email,
job postings). The website extractor is told never to return a personal-name address.

## 3. Balancing test: do the person's interests override ours?

| Factor | Position |
|---|---|
| Relationship | None before the first email. The person is contacted in their business role, at their company's own domain, about their company's website. |
| Reasonable expectation | Directors of limited companies are named on a public register and B2B approaches to them are common. The message is clearly a sales approach (rule `uk.truthful`: never posed as a survey, research or a personal note). |
| Nature of the data | Business contact data only. No special category or criminal offence data. |
| Impact | One short email. A follow-up is possible (up to 3 attempts without a reply, at least 4 days apart: `contact_policy.company_website` in `infra.json`), then nothing. |
| Opt-out | Every email says: "If you'd rather not hear from me again, just reply 'stop' or 'no thanks' and I won't contact you again." The engine checks the wording is present before sending (`uk.opt_out`). A reply with an opt-out or complaint is acted on by rules within minutes, with no person in the loop. |
| Suppression | One global list, checked before every send: the address, its whole domain and the company (`packages/guardrails/src/suppression.ts`). The list only grows; nothing removes an entry (an erased person's address is replaced by its keyed code, never removed). |
| Cooldown | No second approach to the same company within 90 days (`outreach.contact_cooldown_days`, rule `uk.cooldown`). |
| Who is never emailed | Sole traders and partnerships (individual subscribers under PECR), any recipient whose type is unknown (`uk.recipient_type_known`, `uk.corporate_only`), addresses on free-mail domains, addresses verified invalid, catch-all or unknown (`uk.email_verified`). |
| Volume | Limited by inbox warm-up and the engine's caps (start about 10 a day per inbox, cap 40). |
| Transparency | The Article 14 notice (draft: `docs/legal/article14-notice.md`) explains the source, purpose and how to object. The engine checks the page answers before each named-person send. **Gap:** today no email, letter or demo page links to it or to the privacy notice (the footer carries only the opt-out line and trading details). Article 14(3)(b) expects the information at the latest at the first communication, so the footer needs a link before named-person sends start. That is a code change for you to approve. |
| Holdout | About 15% of each outreach batch is chosen at random instead of by score, so we can measure whether the scoring works. Those companies get exactly the same message rules, checks, opt-out and suppression. Being in the holdout changes only *why* a company was picked, not what happens to it. |
| Security | Data is held in Cloudflare D1 behind Cloudflare Access (single user). API keys are write-only secrets. `[FILL IN: anything else you do, e.g. 2FA on Smartlead and Cloudflare]` |

**Conclusion (draft).** On these facts the legitimate interest is not overridden, because the contact
is in a business role, limited in volume, clearly labelled, easy to stop, and stopped for good once asked.
`[FILL IN: your conclusion and signature]`

## 4. Retention

- Outreach records (who was contacted, when, what was sent, the reply): `[FILL IN: period, for example
  2 years from last contact]`.
- Suppression list: kept indefinitely, because deleting it would mean contacting the person again.
- Named contact details from paid finders: the source registry records `retain_days: 365` for
  `treg_people`, `neverbounce` and `treg_local_business`.
- **Gap to close before relying on these periods:** the engine records `retain_days` but nothing
  deletes data when it expires today, and verification claims are append-only by design. A deletion job
  (or a documented manual process) is needed. `[FILL IN: how you will delete]`

## 5. Rights

Object (absolute for direct marketing: reply "stop", or email `[FILL IN]`), access, rectification,
erasure, restriction, complaint to the ICO. An objection is honoured by adding the address, domain and
company to the suppression list. An erasure request is handled on the dashboard (Controls → Privacy
requests) with its one-month deadline tracked on the Hub: after Archie approves it, everything we hold on
the person is wiped, and the only things kept are a keyed code made from their email (HMAC-SHA-256 with a
secret key we hold, so they're never contacted again; a plain address already on the list is replaced by
that code, never removed), the public Companies House register facts we copy, and, for a customer, the
accounting records the law requires. Claims from other sources that name the person are redacted in place.

## 6. Sources of the personal data

| Source | What | Lane |
|---|---|---|
| Companies House (register, API, bulk files) | Company details, officers' names and roles | open |
| The company's own website | Role email address, company number, trading postcode, job titles | open |
| MapsData Google Maps listings via treg | The email/website the business publishes on its own listing | paid_own_use |
| treg work-email finder | A named person's work email | paid_own_use |
| NeverBounce | Whether an address is deliverable | paid_own_use |
| Exa web search, Gemini grounding | Finding the company's pages | paid_own_use |

`paid_own_use` data feeds only our own outreach, never a customer report or the x402 endpoint (enforced
in the query layer and tool registry).

## 7. Sign-off

| | |
|---|---|
| Assessed by | `[FILL IN]` |
| Approved by | `[FILL IN]` |
| Date | `[FILL IN]` |
| Reference (goes in `lia_ref`) | `[FILL IN]` |
