# Outbound phase 5: send rules and offers

Plan: `PLAN-outbound.md` §8–§10 and §11 Phase 5 (approved 2026-12-05). Checks: `pnpm gate:outbound
--phase 5` → `docs/gates/outbound-phase-5-checks.md` (11/11 passed). Fakes only: **£0 external spend**.

## What was built
- **Send rules: market packs uk@2 and us@2.** v1 is kept, but the newest pack applies to every send
  (rule 16). The six new rules are:
  - UK free-mail addresses are never emailed.
  - A named UK address is emailed only when all of these hold:
    - the business is a Ltd or LLP;
    - the address is on the business's own domain;
    - it was verified `valid`;
    - its provenance is recorded (source, tool, when);
    - your legitimate interests assessment (LIA) reference is recorded.
  - US named addresses need the same proof.
  - Only `valid` is ever sendable. Catch-all, unknown, invalid and disposable addresses are held and
    counted, never sent.
  - A **pre-check** runs the recipient rules alone, before anything is built for a business.
- **Routing in code (not a model):** each business is routed to email, a letter (`sme_letter`) or held.
  A sole trader, an unknown company type, an unmatched UK business or one with only a free-mail address
  is never emailed.
- **Three per-business nodes.** They hold only the tool registry, never a model, and each checks the
  campaign allocation before any call:
  - **`contacts_find@1`** reads the directors (at most 2, or LLP members) from the Companies House
    officers fact. It asks treg for each one's work address and keeps a hit only on the business's own,
    non-free domain. It then picks the best contact (a named person first, else a role address such as
    info@).
  - **`verify_email@1`** checks the address with NeverBounce and reuses the result for 30 days. A
    simulated (dry-run) check records nothing and leaves the business waiting.
  - **`report@1`** says what we found about the business for its offer. It is built in code from data we
    already hold (Maps listing, engine signals) plus its home page:
    - the page checks are reachable, https, mobile-ready and copyright year;
    - the page is untrusted data and never reaches a model;
    - it runs **only after** the address is verified valid and the pre-check passes, both read from
      storage.
- **`next_best_offer@1`** scores every offer from the business's signals, using weights in `offers.json`
  v2 (assumed). It picks only an offer that is ready to fulfil, and keeps one offer per 60-day contact
  window.
- **Pull-based queue.** The scheduled `enrich_queue` job works out how many sends the inboxes can make
  in the next 7 days:
  - It splits that capacity 40/30/30 across ICP, signal and local leads; a share one origin can't use goes
    to the others.
  - It moves only that many approved businesses to `queued`, and only queued businesses are looked up and
    paid for.
  - It runs the pipeline contacts → verify → pre-check → report only when spending is allowed (kill
    switches off).
  - A business that can't be sent is `held` with its reason.
- **Send queue page** (`#/map/queue`, linked from Map) shows:
  - the 7-day capacity, the split and what would be pulled next (a preview that moves nothing);
  - held reasons;
  - live arms against the cap of 6;
  - money spent on businesses never contacted.
- **Arms cap 6.** A plan answer that would take live campaigns above 6 is refused when allocations are
  made.
- **Opportunity #1, signal version** (`opportunity-1-signal.json`: v2, `origin: signal`, pack uk@2). It
  is proposed on the existing contract card for you to sign; v1 is unchanged. No signal campaign is
  planned until v2 is live with your approval.
- **Migration core 0045:** cost events now carry `business_id` (so never-contacted spend can be
  reported), and a new `outbound_reports` table holds one report per business × campaign × offer.

## Protocol
| Check | Result |
|---|---|
| `pnpm check` (typecheck + lint + tests) | pass (lint: 8 warnings and 1 info, all in files this phase didn't touch) |
| Full suite | **172 files, 1,426 tests passed, 0 skipped** (before: 170 files, 1,372) |
| Pass + fail test per new rule | yes: one pass and one fail for each of the 6 pack rules, routing, contacts, verify, report order, next best offer, queue split and arms cap (`send-rules.test.ts`, 39 tests) |
| Hard-gate test | still passes; the three new tool nodes refuse an unallocated business before any call, with zero cost events (test and eval) |
| Architecture tests | pass, with 5 new: the send-rule nodes never call a model; only contacts_find, verify_email and report hold registry tools; report checks gate → verify → pre-check before it reads a page; the two paid tools are capped and need an allocation; only `=== "valid"` is ever sendable |
| Migrations up/down + placement | 0045 runs up, down and up again to the same schema (placement test); `outbound_reports` placed in core, no cross-store foreign key; **prod-copy rehearsal** `pnpm rehearse:prod` passed (core 45, facts 8, telemetry 6) |
| **End-to-end smoke on fakes** | pass: queued → contacts → verify → pre-check → report → `enriched`. Catch-all → held and counted. No LIA → a named address never passes. Dry-run verify → stays queued with nothing recorded |
| Eval sets (fakes) | 4 new sets, all pass: `contacts_find` 8 cases (known answers 1.0, unallocated calls 0, off-domain kept 0); `verify_email` 7 (1.0, catch-all sendable 0, unallocated calls 0); `report` 7 (1.0, before verify 0, on blocked 0); `next_best_offer` 8 (1.0, non-ready picked 0) |
| Cost on fakes ≤ 1.5× estimate | pass: contacts_find £0.0006 per run (estimate £0.005); verify_email £0.0047 (estimate £0.0063); report £0 (estimate £0.012, as rank calls aren't made); next_best_offer £0 (estimate £0) |
| Paid calls carry a cap | yes: `people_email_find` max £0.04, `verify_email` max £0.0063, both `requires_allocation`; each business's enrichment runs as one task with a £0.12 budget |
| UI at 390 px | seeded, empty and error states: no sideways scroll (`tests/outbound-queue-ui.test.ts`). Screens are in `docs/screens/outbound-5/` |
| CI | green: https://github.com/archiejenko/Agent-engine/actions/runs/47571620484 (commit aba69a2). The first run (330a840) failed on a pre-existing shell-test race, fixed below |

## Changed old tests (why)
- `guardrails.test`: the config now holds 4 packs and 28 rules (was 2 and 22), because uk@2 and us@2 were
  added and v1 was kept.
- `gates/v4-phase2.ts`: the pack check compares against the number of packs in config rather than a
  fixed 2.
- `opportunity-runtime.test`: a send's comply result now names pack `uk@2` (was `uk@1`), because the
  newest pack applies to every send. The result is still "allow".
- `app.test`: the health check counts 45 core migrations (was 44).
- `graph/nodes.test`: the catalogue lists the four new nodes, and the deterministic list includes them
  (none calls a model).
- `nodes/evals.test`: 18 eval sets (was 14).
- `os-shell.test` (a flake CI hit on this phase's first run): the test read the status pill before the
  status request had answered, and got "Checking…". It now waits for the answer (up to 10 s), then makes
  the same assertion.
- `architecture.test` "allocation state moves only in …": `packages/nodes/src/queue.ts` is added. The pull
  queue is the only new place that moves an allocation (approved → queued → enriched or held), and it
  re-checks the gate first.

## Found and fixed during the phase
- Bumping `opportunity-1.json` to v2 in place broke 24 tests, because existing tasks point at v1. The
  signal version is a separate file and a separate contract you sign instead.
- The registry wraps a REST tool's answer in `body`; contacts_find first read the wrong level and kept
  nothing.
- With an inbox just added (daily limit 0, warming), the queue had no capacity. The health step sets the
  limit, and the test and page say "No inbox can send yet".
- The report eval wrote the suppression list directly. It now goes through the one suppression
  function.

## Deviations
- **Rank-based reports aren't built.** Marketing and reputation offers need Local Falcon rank, which
  isn't a registered tool. Those reports are refused as `not_available` until Phase 8 confirms the treg
  catalogue. Ads and social calls wait for the same step. `web_build` (the only ready offer) needs none of
  them, so its report costs £0.
- **Named-person sends are blocked** until you record an LIA reference (`lia_ref` in `send-rules.json`).
  Until then only role addresses are used (known bias #33).
- **The bandit isn't built.** Moving share between origins after 200 sends each is configured, but it
  needs real sends, so it comes with Phase 6.
- **Letters:** `sme_letter` routes are held with reason `route:sme_letter`. The letter playbook exists
  but isn't wired into the queue.
- Tags still can't be pushed from this session: `outbound-phase-5` is a local tag.

## Anything you need to do
Nothing now. Before named people are emailed (by Phase 9), write your legitimate interests assessment
and give me its reference for `send-rules.json`. When it appears on the contract card, decide whether to
sign opportunity #1's signal version.
