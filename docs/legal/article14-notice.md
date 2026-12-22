# Article 14 notice page (text for `named_person.notice_url`)

> **DRAFT for Archie to edit and approve. Not legal advice.** Written by Claude Code on 2026-12-22 to
> match `docs/legal/lia.md` and `docs/legal/privacy-notice.md`. Every `[FILL IN]` is a fact that isn't in
> the repo. Publish the text below (from "Why EJTECH has your work email" down) on ejtech.co.uk, then put
> the page's `https://` address in `packages/config/src/send-rules.json` → `named_person.notice_url`.
> The engine checks the page answers 200 before every named-person send. Linking this page from the email
> footer is a separate code change (see the LIA, Transparency row).

---

## Why EJTECH has your work email

You may have had a short email from Archie at EJTECH about your company's website. This page explains
where your details came from, what we do with them and how to stop it. It's the notice the UK GDPR
(Article 14) asks for when we didn't get your details from you.

### Who we are

EJTECH Ltd, a web design business in Manchester. Registered in England and Wales, company number
`[FILL IN]`, registered office `[FILL IN]`. ICO registration number `[FILL IN]`.
Contact: `[FILL IN: email address]`.

### What we hold about you

- Your name and your role at the company, as published on the Companies House register.
- Your work email address at your company's own domain.
- When we found that address, which service found it, and whether it was checked as deliverable.
- What we sent you, when, and any reply you sent us.

We don't hold your home address, personal email, phone number or social media profiles, and our emails
don't track whether you opened them or clicked a link.

### Where it came from

- **Companies House**: the public register of UK companies and their directors.
- **Your company's website and its public business listing** (for example its Google Maps listing).
- **A work-email finder service** (treg, which routes the search to one of several email-lookup
  providers) and **NeverBounce**, which checks that an address can receive email.
- `[FILL IN: any other source you add]`

### Why we use it, and our lawful basis

To offer your company website design and website care services. Our lawful basis is **legitimate
interests** (UK GDPR Article 6(1)(f)): we have a business interest in offering our services to companies
that might need them, and we've assessed that a short, clearly labelled business email to a company
director, with an easy way to stop, doesn't override your interests. Our assessment reference is
`[FILL IN: lia_ref]`; you can ask us for a summary.

We only email directors of limited companies, at their company's own domain. We never email sole traders
or partnerships this way, never use free-mail addresses, and never contact the same company more than
once in 90 days.

### Your right to object, and how to stop us

You can object at any time, and we'll stop. Either:

- reply **"stop"** or **"no thanks"** to any email from us, or
- email `[FILL IN: address]`.

We then add your address, your email domain and your company to our suppression list, so nobody at your
company is contacted again. We keep that suppression entry permanently: it's the only way to make sure we
don't contact you again.

### How long we keep it

- Our record of contacting you: `[FILL IN: period]` from our last contact.
- Contact details found through email-finder services: up to 12 months, unless you become a customer.
- Your suppression entry: permanently (see above).

### Who we share it with

Service providers who process it for us: our email sending service (Smartlead), Cloudflare (hosting and
database), the email-finder and email-checking services named above, and the AI model providers we use to
help draft emails (Anthropic; Google for research). `[FILL IN: check this list against your contracts; add
any transfers outside the UK and the safeguard for each]`. We don't sell your data.

### Your other rights

You can ask for a copy of what we hold, ask us to correct or delete it, or to restrict how we use it.
Email `[FILL IN]`. If you're unhappy with how we've handled your data, you can complain to the
Information Commissioner's Office: ico.org.uk/make-a-complaint, 0303 123 1113.

### Our full privacy notice

`[FILL IN: link to the privacy notice on ejtech.co.uk]`

*Last updated: `[FILL IN]`*
