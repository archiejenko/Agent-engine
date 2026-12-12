# Outbound phase 7: the cockpit and the end-to-end run — PASSED

Plan: `PLAN-outbound.md` §10–§11 Phase 7 (approved 2026-12-05), plus Archie's Phase 7 decision (2026-12-07):
option A, extended, logged as **D10** (business-controlled domain + UK/US market split) and **D11** (the
named-person switch). Checks: `pnpm gate:outbound --phase 7` → `docs/gates/outbound-phase-7-checks.md`
(**10/10 pass**). Fakes only: **£0 external spend**.

The first run of this phase stopped on a rule conflict: the existing `send_email` rules refused every
map-found, no-website business. Archie chose option A, extended; it is built below and the end-to-end run
now passes.

## What was built
- **Missions** (`#/missions`): one card per approved campaign. Open one to see its funnel:
  1. in the registry;
  2. mapped;
  3. approved;
  4. resolved;
  5. contact found;
  6. address valid;
  7. sent;
  8. replied;
  9. positive;
  10. paid.

  Every step shows what was spent there and the cost per business so far. Simulated (dry-run) spend is
  shown separately and never mixed with real money. Synthetic campaigns are hidden unless asked
  (`?synthetic=1`).
- **Tracks** (top of Missions): offer research (icp), signals and the Maps map (local), side by side.
  Each shows cost per sendable lead, reply rate, margin per £ and its current share of the queue, with
  the reason for the split. Real sends and real spend only.
- **CRM row** (company page, new "Outbound" panel). It shows:
  - market, region, cells (with the Maps rating and reviews) and origins;
  - signals: values from untrusted pages are hidden;
  - contacts, with where each came from and whether the address is valid;
  - the next best offer and why;
  - campaigns and the last touch;
  - expected value (assumed), real value and spend.
- **Command** (`#/`): one headline sentence ("1 campaign: 2 sent, 1 replied, 0 paid. 2 things need you.")
  and the key numbers, all counted in code. Below them sit the top three open decisions, with a link to
  Needs you. Nothing on Command answers anything; the old cockpit stays below it.
- **Held items, batched**: once a day, each campaign with held leads gets **one** Needs-you card, not one
  per lead. The card groups them as quarantine, address problem, compliance, suppressed or other.
  - "Keep held" is the safe default: no answer, or "keep", changes nothing.
  - "Release" (your recorded answer through `/api/decisions/:id/decide`) frees only the listed
    businesses that are still held.
  - The card is made by the `enrich_queue` job after each pull.
- **D10, business-controlled domain.** An address may be emailed when its domain is the business's website
  domain, or the domain of an email/website the business publishes on its own Maps listing (Facebook joins when
  that source exists). Each domain carries where it came from (source, field, fetched_at), stored on the touch
  (`address_basis`, `domain_provenance`; migration core 0046). Free-mail domains never count.
  - `treg_local_business` (the Maps data) now has the same contact limits as an address from the company's
    website: 1 recipient, 3 attempts without a reply, 4 days apart. `treg_people` still has none.
  - **UK:** Gmail/Hotmail stay blocked. A UK business with no business-controlled email gets a **letter** when
    its campaign allows letters, otherwise it is held. Letters are **off** in `send-rules.json`
    (`letters.allowed: false`) until you switch them on. In a dry run a letter is prepared (PDF + unpublished
    demo page) and waits for your weekly print batch.
  - **US:** a Gmail-type address is allowed only if it is exactly the one the business publishes on its own
    listing, NeverBounce says valid, and the CAN-SPAM pack passes. The send records
    `basis = business_published_address`.
- **D11, the named-person switch.** A named person is emailed only when the LIA reference is set, the Article 14
  notice page URL is configured **and answers 200** (checked each run), the business is a UK Companies
  House-matched company, and the contact is valid with its provenance. Today the LIA and the URL are both
  empty, so named people stay off. The tests check both states.
- **Packs uk@3 / us@3** carry the new rules (`*.controlled_domain`, `us.free_mail_published`, `*.named_switch`).
  `send_email` re-checks all of it itself, reading from storage, never trusting what the caller passes.
- **End-to-end test on fakes** (`outbound-e2e.test.ts`), 9 steps, every number checked against a hand count:
  1. A URL goes through offer research to an ICP, which puts its cell on the scrape list.
  2. Two cells are mapped: Bolton plumbers (4 rows, 3 matched to companies) and Tampa plumbers (1 row,
     Joe's Plumbing, a published Gmail address).
  3. A plan is made and approved through `/decide`: UK Alpha, Beta and Gamma (Gamma as a letter), US Joe's.
     Dave's Drains (UK, Gmail only, not matched) is never in it.
  4. Enrich: Alpha valid; Beta a catch-all, held; Gamma (no website, no business email) gets a **dry-run
     letter** addressed to its registered name and office; Joe's valid.
  5. Alpha's email passes every check on a business-controlled domain (uk@3, basis
     `business_controlled_domain`, provenance = its Maps listing) and is **sent in a dry run**.
  6. (5b) Joe's (US) published Gmail passes us@3 and is **sent in a dry run**, basis
     `business_published_address`.
  7. (5c) Dave's Drains: never approved, so never touched: no call, no spend, and `send_email` would refuse
     its Gmail anyway.
  8. The CRM and Missions numbers match the hand count (UK: 1 sent; US: 1 sent).
  9. Beta's held lead makes one batched card, answered only through `/decide`.

## Protocol
| Check | Result |
|---|---|
| `pnpm check` (typecheck + lint + tests) | pass |
| Full suite | **178 files, 1,514 tests passed, 0 skipped** (before this decision: 177 files, 1,491) |
| Pass + fail test per new rule | yes: `d10-d11.test.ts` (12 tests): controlled domains + provenance, contact policy, UK split (letter/held, refusal), US published free-mail (route, send_email, comply), the parser and contact picker, and the named switch off/on; plus `cockpit.test.ts` (10) for the cockpit |
| Hard-gate test | still passes. A letter goes only through `prepare_letter`, which needs a `letter` allocation; releasing a held lead moves state only through `applyHeldAnswer` |
| Architecture tests | pass (53), with 3 new: the domain rule, named switch and letter node never call a model; a letter goes out only through `prepare_letter` behind the allocation gate; `send_email` re-reads the controlled domains and the named switch itself |
| Migrations up/down + placement | migration core 0046 (`touches.address_basis`, `domain_provenance`) up → down → up in the placement test; prod-copy rehearsal `pnpm rehearse:prod` passed (core 46, facts 8, telemetry 6) |
| End-to-end smoke on fakes | **all 9 steps pass** (above) |
| Cost on fakes ≤ 1.5× estimate | pass: the new rules are deterministic (£0). The E2E's spend is the existing per-call fake prices; Dave's Drains costs £0 and 0 calls |
| UI at 390 px | Missions (seeded, empty, error), the funnel, the CRM row (seeded, error) and Command (seeded, empty): no sideways scroll (`tests/outbound-cockpit-ui.test.ts`, 7/7). Screens in `docs/screens/outbound-7/` |
| CI | green: https://github.com/archiejenko/Agent-engine/actions/runs/47790005674 (commit 8535bee). Tag `outbound-phase-7` is made locally; tag pushes are refused from this session, so it is not on GitHub |

## Changed old tests (why)
Every change follows from D10/D11; none loosens a check.
- `guardrails.test` config sync: 4 packs / 28 rules → 6 / 33 (the new uk@3, us@3 and their 5 rules).
- `send-rules.test`:
  - the routing inputs gain `email_controlled` / `email_published` (new required fields);
  - "the newest pack applies": uk@2/us@2 → uk@3/us@3;
  - named off-domain / no-LIA cases are now also blocked by `uk.controlled_domain` / `*.named_switch` (one
    more id in each expected list);
  - "with an LIA recorded, a named director": now also passes `notice_status: 200` (D11 needs the notice page);
  - "without an LIA": the held reason also names `uk.named_switch`.
- `send-reply.test`:
  - the role-address touch: pack uk@2 → uk@3, plus `address_basis`;
  - named person + LIA: refused until the notice page answers 200, then passes as before;
  - "send@1 refuses a named person without an LIA": the touch is built with `notice_status: 200` first, so the
    test still checks send@1's own LIA refusal.
- `smoke.test`: each fake business's comply input names its own domain (D10 now checks the address is on it).
- `apps/api` `app.test` health: migrations 45 → 46 (core 45 → 46), for 0046.
- `apps/api` `opportunity-runtime.test`: comply pack uk@2 → uk@3.
- `outbound-e2e.test.ts` is this phase's own test: the step that pinned the old refusal is replaced by the
  passing sends, and the letter and US steps are added.

The dashboard's two intended screen changes from the first run (Missions page, Command headline) stand.

## Deviations
- **Letters are off in config.** The E2E switches them on in its own rules; production stays off until you set
  `letters.allowed: true` in `send-rules.json`.
- **A letter counts as "enriched", not "sent"**, until your print batch posts it.
- **Maps rank isn't shown** (`maps_rank` is null): Local Falcon arrives in Phase 8, and only for rank offers.
- **"In the registry"** is known only for campaigns made from Market Map cells.
- **Expected value** = the plan's assumed P(paid) × the offer's price, labelled assumed (rule 23).
- New known biases #44–#49 in `docs/known-biases.md`.

## Open items for Archie (as reported; see the follow-up below for what was settled)
1. **US opt-out wording (#49).** `us.opt_out` doesn't accept the quoted footer ("reply 'stop'") the way
   `uk.opt_out` v2 does, so US drafts need "reply stop" unquoted. I didn't change the rule (compliance rules are
   yours). Recommendation: give `us.opt_out` the same quote handling as the UK rule.
2. **Letters:** switch on `letters.allowed` when you're ready to print and post.
3. **Named people:** set `lia_ref` and `named_person.notice_url` (the Article 14 page, D4) to switch D11 on.
4. **US named addresses** found on Maps (e.g. `joe@joesplumbing.com`) are refused (#44); say if you want
   addresses the business publishes on its own listing treated as role contacts.

## Follow-up after acceptance (Archie, 2026-12-07)
Checks: `pnpm gate:outbound --phase 7` → **13/13 pass** (the 10 above plus 3 new). Fakes only, £0.

What changed:
1. **us.opt_out v2:** quote marks are normalised as in the UK rule. The E2E US email now carries only the
   standard footer, and the test checks that.
2. **Letters** stay off. The Phase 9 checklist (`PLAN-outbound.md`, `docs/live-cutover.md`) now says: real legal
   details, then one printed test letter opted out through its short URL, then letters on **per campaign, on its
   approval card**.
3. **D12, US contacts** (pack us@4, facts migration 0009 `contacts.provider_verified`):
   - a US address the business publishes on its own listing is a business address
     (`business_published_address`), named or not;
   - a US named contact from the people finder needs NeverBounce valid, the finder's mailbox check, confidence
     ≥ **0.9** (proposed; config) and provenance. Pattern-guessed or unverified results are refused;
   - UK D11 is unchanged.
4. **Browser tests** run in their own project, after the rest, one file at a time. No retries.

| Check | Result |
|---|---|
| `pnpm check` | pass, **twice in a row**: 180 files, **1,533 tests**, 0 skipped (before: 178 / 1,514) |
| Pass + fail per new rule | `footer.test.ts` (+5 US), `d12.test.ts` (10), `d12-parser.test.ts` (2) |
| Architecture tests | pass (55), 2 new: every Playwright file is in the capped project; one worker, after the rest, no retries |
| Migrations up/down + placement | facts 0009 up → down → up (placement test); `pnpm rehearse:prod` passed (core 46, facts 9, telemetry 6) |
| E2E on fakes | 9/9 (US step on us@4 with the standard footer) |
| Cost on fakes | £0: deterministic rules; the finder fields come from the same response |
| UI at 390 px | no screen changed; the browser suite passes (61 tests, one file at a time) |

Changed old tests (why):
- `footer.test`: "the US pack is untouched" now checks us.opt_out v2 has the UK rule's params (your decision). The
  helper body adds the sender's postal address, so it can be used for the US pack.
- `outbound-e2e` 5b: the extra "To unsubscribe, reply stop." is removed; pack us@3 → us@4.
- `send-rules.test`: newest pack us@3 → us@4. The US half of "named without an LIA" now checks D12's
  `us.named_contact` refuses an unverified US named address (the UK half is unchanged).
- `d10-d11.test` (this phase's own): us@3 → us@4. The D11 "US business refused" line now checks a UK business
  without a CH match (US named people follow D12).
- `guardrails.test` config sync: 6 packs / 33 rules → 7 / 34.
- `integrations-outbound.test` people finder: the parsed answer gains `confidence: 0.91, verified: true` (the
  fixture now has treg's routing-contract fields).
- `app.test` health: facts migrations 8 → 9.

