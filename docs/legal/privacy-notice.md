# Privacy notice for ejtech.co.uk

> **DRAFT for Archie to edit and approve. Not legal advice.** Written by Claude Code on 2026-12-22,
> consistent with `docs/legal/lia.md` and `docs/legal/article14-notice.md`. Every `[FILL IN]` is a fact
> that isn't in the repo. The demo-page section quotes the line the engine already prints on every demo
> page (`DEMO_PRIVACY_LINE` in `packages/infra/src/demo-visits.ts`); if you change one, change both.
> `docs/live-cutover.md` Stage 0 asks for this notice to be linked from every email footer, letter and demo
> page. None of them link to it yet; that's a code change for you to approve.

---

## Privacy notice

EJTECH Ltd ("we") designs and looks after websites for small UK businesses. This notice explains what
personal data we use, where it comes from, why, and your rights.

### 1. Who we are

EJTECH Ltd, registered in England and Wales, company number `[FILL IN]`, registered office `[FILL IN]`.
We're the controller of the data described here. ICO registration number `[FILL IN]`.
Contact: `[FILL IN: email address]`, or write to the registered office.

### 2. Businesses we contact about their website

We find small UK businesses whose website we think we could improve, and contact them by email or, in
some cases, by post.

**What we use.** Company information (name, number, status, registered office, industry codes, accounts
type, date of incorporation, and the names and roles of its directors) and the company's business contact
details: a general address such as info@ or hello@, or a director's work email address at the company's
own domain. We also keep a record of what we sent and any reply.

**Where it comes from.** Companies House; the company's own website; its public business listing (for
example on Google Maps, obtained through a data provider); a work-email finder service and an
email-checking service (NeverBounce); public procurement and planning records (Find a Tender, Contracts
Finder, planning data) and The Gazette, for company information. `[FILL IN: check this list]`

**Why, and our lawful basis.** To offer our services to businesses that may need them: legitimate
interests (UK GDPR Article 6(1)(f)). Our assessment is on file (reference `[FILL IN]`). If a director's
work email is used, the page at `[FILL IN: notice page URL]` explains this in more detail.

**Our rules.** We only email limited companies and other corporate bodies, never sole traders or
partnerships. Every email says it's a sales approach and tells you how to stop. We don't contact the same
company more than once every 90 days. Our emails don't use open or click tracking. Some of the businesses
we contact are picked at random rather than by our scoring, so we can check our scoring is useful; they
get exactly the same treatment and the same way to opt out.

**How to stop us.** Reply "stop" or "no thanks" to any email, or email `[FILL IN]`. For letters, use the
code and short web address printed on the letter, or email us quoting the code. We add the address, its
email domain and the company to a suppression list that we check before every email or letter. That
entry is kept permanently so we don't contact you again.

### 3. Sample (demo) web pages

If we've made a sample homepage for your business, the page says:

> "This sample page records that it was opened and for how long. No cookies are set and no IP address or
> device details are stored."

That's all it records: the page, whether it was opened from the printed QR code or a typed link, the time,
and how long it was visible. We use it to see whether the sample was useful. Sample pages are taken down
after `[FILL IN: the engine's setting is 30 days, letters.demo_expiry_days]`.

### 4. Customers

If you buy from us we use your name, business contact details, payment records (payments are handled by
Stripe; we don't see your card details) and the content you send us for your website, to provide the
service and meet our accounting obligations: contract (Article 6(1)(b)) and legal obligation
(Article 6(1)(c)). `[FILL IN: anything else, e.g. hosting provider]`

### 5. Who we share data with

Service providers that process data for us: Cloudflare (hosting and database), Smartlead (email sending),
Stripe (payments), email-finder and email-checking services, a printing and postage service for letters
`[FILL IN: name]`, and AI model providers that help us draft and check emails (Anthropic) and research
businesses (Google). `[FILL IN: confirm the list, and for any transfer outside the UK the safeguard used
(e.g. UK IDTA or adequacy)]`. We don't sell personal data.

### 6. How long we keep it

| Data | Kept for |
|---|---|
| Records of contacting a business | `[FILL IN]` from the last contact |
| Contact details from email-finder services | Up to 12 months unless you become a customer |
| Suppression list entries | Permanently, so we never contact you again |
| Demo-page visit records | `[FILL IN]` |
| Customer and payment records | `[FILL IN: typically 6 years for accounting]` |

### 7. Your rights

You can object to direct marketing at any time, and we'll stop. You can also ask for a copy of your data,
or ask us to correct, delete or restrict it. Email `[FILL IN]`. We'll reply within one month. You can
complain to the ICO: ico.org.uk/make-a-complaint, 0303 123 1113.

**Deleting your data.** Ask us at `[FILL IN]` and we'll delete what we hold about you within one month:
the email address we found, our checks on it, what we sent you and any reply, and our notes. We'll
confirm when it's done.

**What we keep, and why.**
- **A code made from your email address (and, if we only had your name, from your name and company), so we
never contact you again.** The code is made with a secret key that only we hold and that is never stored
with the list. Without that key the code can't be turned back into your address or matched to it, which
is why we can keep it without keeping your address. We use it for one thing: to recognise your address
if it turns up again, so we don't contact you.
- **What the public Companies House register says about you as a director or person with significant
control** (your name, role, dates of appointment, and month and year of birth). This is a public record
that we copy. Deleting our copy wouldn't remove it from the register, and we use it to check facts about
companies, not to contact you. You can ask Companies House about your register information, including
restricting your home address: gov.uk/government/organisations/companies-house.
- `[If you were a customer:]` invoices and payment records, for six years, because the law requires us to
keep accounting records.

Backups of our database are kept for up to 30 days, after which the deleted data is gone from them too.

### 8. Changes

We'll update this notice when what we do changes. Last updated: `[FILL IN]`.
