# Outbound phase 7: the cockpit and the end-to-end run — NOT PASSED (stopped on a rule conflict)

Plan: `PLAN-outbound.md` §10–§11 Phase 7 (approved 2026-12-05). Checks: `pnpm gate:outbound --phase 7`
→ `docs/gates/outbound-phase-7-checks.md` (7/7 checks pass). Fakes only: **£0 external spend**.

**Why it isn't passed:** the end-to-end run reaches the send step and the **existing** `send_email`
outreach rules refuse it. Making it pass means loosening a guardrail, and that's your call, not mine
(see "Open question" below). The test pins today's refusal, so it will tell us the moment the rule changes.
The tag `outbound-phase-7` was **not** made.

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
- **End-to-end test on fakes** (`outbound-e2e.test.ts`), in seven steps, with every number checked against
  a hand count:
  1. A URL goes through offer research to an ICP, which puts its cell on the scrape list.
  2. The Bolton plumber cell is mapped: 3 rows, 2 matched to companies.
  3. A plan is made and approved through `/decide`: 2 allocated.
  4. Enrich: Alpha becomes valid; Beta is a catch-all and is held.
  5. Send in a dry run: **refused (see below)**.
  6. The CRM and Missions numbers match the hand count.
  7. One held card is made and answered.

## Protocol
| Check | Result |
|---|---|
| `pnpm check` (typecheck + lint + tests) | pass |
| Full suite | **177 files, 1,491 tests passed, 0 skipped** (before: 174 files, 1,462) |
| Pass + fail test per new rule | yes: `cockpit.test.ts` (10 tests): funnel, synthetic, holdout, tracks, held cards (one card, default/keep, release) |
| Hard-gate test | still passes. Releasing a held lead moves state only through `applyHeldAnswer`, in the plan module, on your recorded answer |
| Architecture tests | pass, with 5 new (`outbound Phase 7: the cockpit`): the cockpit routes are GET only; the cockpit figures never call a model or a tool, or move an allocation; the new screens have no decide call; a held answer moves allocations only in the plan module; every cockpit touch query excludes the holdout |
| Migrations up/down + placement | no migration this phase; placement test passes; prod-copy rehearsal `pnpm rehearse:prod` passed |
| End-to-end smoke on fakes | **steps 1–4, 6 and 7 pass; step 5 (send) is refused by the existing outreach rules**: open question below |
| Cost on fakes ≤ 1.5× estimate | pass: the cockpit is deterministic (£0). The E2E run's spend is the existing per-call fake prices |
| UI at 390 px | Missions (seeded, empty, error), the funnel, the CRM row (seeded, error) and Command (seeded, empty): no sideways scroll (`tests/outbound-cockpit-ui.test.ts`). Screens are in `docs/screens/outbound-7/` |
| CI | green: https://github.com/archiejenko/Agent-engine/actions/runs/47651822986 (commit d0fcf68) |

## Changed old tests (why)
- None was edited. Two old screens changed on purpose:
  - the Missions placeholder is replaced by the real page;
  - Command (`#/`) now has the headline above the old cockpit.

  The existing dashboard tests pass unchanged.

## Open question (the reason for stopping)
The end-to-end send of a Maps-found business's `info@` address is refused by `send_email`'s existing
checks (`packages/infra/src/outreach.ts`), for two reasons:
1. **No contact policy for Maps-listed addresses.** `infra.json` has a policy for addresses from the
   company's own website, but none for `treg_local_business` (the Maps data). So no address found on the
   map can ever be emailed, even in a dry run.
2. **The role address must be on the business's own website domain.** `web_build` is aimed at
   businesses with **no** website, so its targets never have one, and no `web_build` email from the map
   can pass.

I added a policy to try it, found reason 2 behind it, and **undid the change**. Loosening a guardrail
isn't mine to decide. Options:
- **A (my recommendation):**
  - add a `treg_local_business` policy, the same as the website one (1 recipient, 3 attempts, 4 days
    apart);
  - accept a non-free-mail domain from the business's own Maps listing as its own domain, for companies
    matched to Companies House, with where it came from recorded.

  Gmail or Hotmail addresses would still be refused.
- **B:** keep the rule. `web_build` goes only to businesses with an outdated website; businesses with no
  website get letters.
- **C:** leave it as it is: no `web_build` emails from the map.

Also before Phase 9: the same check still refuses any named person's address (role addresses only),
even once you record an LIA. That needs the same kind of decision.

## Deviations
- **Maps rank isn't shown** (`maps_rank` is null): the Local Falcon tool arrives in Phase 8, and only for
  offers that use rank.
- **"In the registry"** is known only for campaigns made from Market Map cells; others show "not known".
- **Expected value** = the plan's assumed P(paid) × the offer's price, labelled assumed (rule 23).
