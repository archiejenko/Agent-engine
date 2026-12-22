# Review pack: s6.uk_rules — UK email outreach rules and where the engine enforces them

Prepared by Claude Code, 2026-12-22. Not legal advice. Check each rule against current ICO guidance, answer
yes or no, then send me the answers.

**Guidance to read:**
- ICO, Business-to-business marketing: ico.org.uk/for-organisations/direct-marketing-and-privacy-and-electronic-communications/business-to-business-marketing/
- ICO, Electronic mail marketing (PECR): ico.org.uk/for-organisations/direct-marketing-and-privacy-and-electronic-communications/guide-to-pecr/electronic-and-telephone-marketing/electronic-mail-marketing/
- GOV.UK, Trading disclosures: gov.uk/government/publications/trading-disclosures

(ico.org.uk answered HTTP 403 to my requests on 2026-12-22, so I haven't checked these rules against the live pages, and
every rule's `checked_against_source` is `false` in config.)

**Where the rules live:** `packages/config/src/market-packs.json`, pack `uk` version 3 (status `draft`). Each
rule names a check function in `packages/guardrails/src/comply.ts`. Every send runs every rule; one failure
blocks the send. Send window: Monday–Friday, 09:00–17:00 London time.

| Rule | What the engine does | Code | Right? (Y/N) |
|---|---|---|---|
| `uk.corporate_only` | Emails only corporate subscribers; sole traders and partnerships need prior consent, which we don't collect, so they're never emailed | `comply.ts:164` | |
| `uk.recipient_type_known` | Blocks the send if the recipient type is unknown | `comply.ts:162` | |
| `uk.corporate_evidence` | The business must be a Companies House-matched ltd, plc, llp, guarantee company or unlimited company | `comply.ts:168` | |
| `uk.opt_out` | Every email must contain a working opt-out. Ours: "If you'd rather not hear from me again, just reply 'stop' or 'no thanks' and I won't contact you again." | `comply.ts:158` | |
| `uk.sender_identified` | Sender name and an address on our own sending domain | `comply.ts:174` | |
| `uk.trading_disclosures` | Registered name, company number and registered office on every email (currently placeholders, so real sends refuse) | `comply.ts:180` | |
| `uk.truthful` | Never poses as a survey, research or a personal note | `comply.ts:154` | |
| `uk.suppression` | Never sends to a suppressed address, domain or company | `comply.ts:143` | |
| `uk.cooldown` | No second approach to the same company within 90 days | `comply.ts:184` | |
| `uk.contact_source` | Every contact comes from a registered source with provenance; never a bought or scraped list | `comply.ts:148` | |
| `uk.controlled_domain` | Address must be on the business's own domain (its website, or the one on its own listing) | `comply.ts:229` | |
| `uk.free_mail` | Never a free-mail address (gmail.com, hotmail.co.uk, btinternet.com, …) | `comply.ts:208` | |
| `uk.email_verified` | Never an address verified as invalid, catch-all or unknown | `comply.ts:272` | |
| `uk.named_email_corporate` | A named person's work email only at a corporate body, on its own domain | `comply.ts:212` | |
| `uk.named_person_verified` | A named-person send needs a verified address, its provenance and an LIA reference | `comply.ts:221` | |
| `uk.named_switch` | Named people only when the LIA reference and the notice page are both set (page must answer 200) | `comply.ts:243` | |
| `uk.lane` | Licensed data never feeds a send | `comply.ts:144` | |
| `uk.channel` | Email only: no AI voice calls, no SMS | `comply.ts:146` | |

## Two things the cutover list asks you to confirm

| # | Question | Yes / No |
|---|---|---|
| 1 | The company-type rule (`uk.corporate_only` + `uk.corporate_evidence`) matches the ICO's "corporate subscriber" guidance? | |
| 2 | The opt-out wording above is clear enough, with nothing to click? | |
| 3 | Open and click tracking stay off (the engine refuses a campaign with either on). Agreed? | |
| 4 | Gap: no email links the privacy notice or the Article 14 notice yet. Want me to add a link line to the footer (a code change)? | |

Send back: a Y/N per rule, the four answers, and the date you read the ICO pages.
