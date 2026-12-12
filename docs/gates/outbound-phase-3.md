# Outbound phase 3: plan generator + hard gate

Plan: `PLAN-outbound.md` §7 and §9, §11 Phase 3 (approved 2026-12-05). Checks: `pnpm gate:outbound --phase 3`
→ `docs/gates/outbound-phase-3-checks.md` (7/7 passed). Fakes only: **£0 external spend**.

## What was built
- **The hard gate** (`packages/guardrails/src/allocation-gate.ts`). A business may be enriched, reported
  on, verified, searched for contacts, written to, lettered or sent to only when all three hold:
  1. A campaign allocation exists for it.
  2. The allocation's approval is your recorded "approve" on an outbound plan, and its opportunity
     version is approved/running with an owner approval of its own.
  3. The allocation's state allows the action. Approved allows only enrichment. Queued and enriched
     allow write, letter and send.

  It is checked at every entry point:
  - **Tool registry:** `people_email_find`, `verify_email`, `send_email` and `prepare_letter` are tagged
    with the action they need. They are refused before they run, before the dry-run decision.
  - **Playbook runner:** `sme_outreach` (write) and `sme_letter` (letter).
  - **The opportunity touch's start:** refused before a task, run or cost exists.
  - **Every compiled outreach graph:** the new `allocation_gate` node. The compiler refuses any graph
    with a path to a send that skips it; it is the first node of every opportunity graph.
  - **send@1:** checks again at send time. When a campaign reaches its stage cap, it opens one
    `outbound_overallocation` card instead of sending. A real send moves the allocation to `sent`.
- **`plan_generate@1`** (deterministic, £0, catalogued, with an eval set). It ranks mapped cells × ready
  offers (only `web_build` today) by expected margin:
  `eligible × P(paid) × (price − cost to serve) − eligible × cost per lead`, with P(paid) = 1/300
  (assumed).
  - **Eligible** means: a company email address, not free-mail, matched to Companies House (UK only),
    not already in a campaign, and fitting the offer.
  - **Grouping:** one campaign per market × offer, each with a 200-send stage test, arms capped at 6 and
    at most 3 campaigns.
  - **What it opens:** one `outbound_plan` card (safe default: reject), plus a record-only inbox card
    when inboxes can't carry the sends.
  - **Rejections:** a rejected place × offer isn't proposed again for 30 days unless the place's data
    changes.
- **Your answer** goes through `/api/decisions/:id/decide` only (`infra/outbound-plan.ts`, the only code
  that creates allocations).
  - **Approve:** each kept campaign becomes a portfolio opportunity (`paid_own_use`, smoke test, explore
    bucket), and exactly its listed businesses are allocated.
  - **Edit:** an edit can only narrow (drop places, lower the number) and makes the campaign version 2.
  - **Leave out:** a left-out campaign allocates nothing and its places are recorded as rejected.
  - **Reject or no answer:** nothing is allocated. Only your reject counts as a rejection.
- **Plan job** `plan_outbound` on the cron. It is free, and doesn't make a new plan while one is open.
- **Plan card** in Needs you and at `#/map/plan`, linked from the Map:
  - one sub-card per campaign: businesses, cost, expected replies, sales and margin (labelled assumed),
    the stage test, and its places;
  - controls: Keep, untick a place, lower the number, then Approve or Reject;
  - below the card, the last plans with who decided each one (you, or the safe default).
- **API:** `GET /api/outbound/plan` is read-only. Simulated plans are shown only with `?synthetic=1`.

## Protocol
| Check | Result |
|---|---|
| `pnpm check` (typecheck + lint + tests) | pass (lint: the same 7 warnings and 1 info as before, none new) |
| Full suite | **167 files, 1,342 tests passed, 0 skipped** (before: 163 files, 1,308) |
| Pass + fail test per new rule | yes: see the checks report |
| **Hard-gate test** | **pass, 7/7** (`apps/api/src/hard-gate.test.ts`). The gate itself, then every gated tool live, both playbooks, the opportunity graph, the API approve path after release, and a forged row. Footprint delta for each: 0 effects, 0 cost events, 0 outbox, 0 touches, 0 letters, 0 emails. Plus a pass test: the gate opens exactly what each state allows, then closes |
| Architecture tests | pass, with 5 new: allocations only from the approved plan; state moves only in send@1, the plan path and the test helper; test helpers only in tests, gates and evals; no SQL outside storage writes allocations; every entry point calls the gate |
| Migrations up/down + placement | no new migrations this phase; placement tests pass; **prod-copy rehearsal** `pnpm rehearse:prod` passed: core 44, facts 8, telemetry 6, nothing misplaced, no cross-store foreign key |
| End-to-end smoke on fakes | n/a until Phase 4 (the plan → approve → allocation path runs end to end in `plan-generate.test.ts` and the browser test) |
| Cost on fakes ≤ 1.5× estimate | pass: plan_generate costs £0 against an estimate of £0 (no tool, no model) |
| UI at 390 px | seeded, Needs you, edited, approved, empty and error states: no sideways scroll. Screens are in `docs/screens/outbound-3/` |
| CI | green: https://github.com/archiejenko/Agent-engine/actions/runs/47517208006 (commit 6442afb) |

## Changed old tests (why)
Since this phase, nothing is sent to a business outside an approved campaign, so every old test that
sends now first allocates its businesses through a real plan decision (`allocateForTest` /
`allocateTestBusinesses`):
- `nodes.test`, `smoke.test`, `smartlead.test`, `infra.test`, `integrations-lanes.test`,
  `integrations-outbound.test`;
- the gates `graph-g3` and `v2-phase3`;
- the send eval, which now also checks that an unallocated company is refused;
- the synthetic world.

Other changes:
- `graph/interpreter.test`, `opportunity/compile-config.test`, `nodes/compiled-smoke.test`: opportunity
  graphs now start with the `allocation` node.
- `infra/ladder.test`: the new node's autonomy rung (R0).
- `graph/nodes.test`, `nodes/nodes.test`: the catalogue and the deterministic list now include
  `plan_generate`.
- `nodes/evals.test`: 12 eval sets (was 11).
- `tests/first-load.test`, gate `v4-phase1`: they build the synthetic world without allocating, because
  they check a fresh database.

## Found and fixed during the phase
- The opportunity graph grew one node deeper than the policy allowed (`max_depth` 10 → 11).
- The plan and capacity cards first carried `money_kind = real`. Their figures are placeholders, so
  both are now `assumed` (rule 23).
- An edit to 0 businesses was accepted (an empty campaign). It must now be at least 1; to send none,
  leave the campaign out.
- A synthetic service's plan wasn't marked synthetic. The job now passes the flag through (rule 10).

## Deviations
- **Opportunity #1 sends nothing until Phase 4.** Its businesses have no allocation yet. PLAN-outbound.md
  §1 moves it to `origin = signal` with an allocation, in a new version you sign, in Phase 4. Until then
  the gate refuses its touches.
- The plan card is a custom card inside Needs you. It still answers through the one `/decide` path.
- Tags still can't be pushed from this session: `outbound-phase-3` is a local tag.

## Anything you need to do
Nothing now. When the first real plan card appears (after Phase 8 mapping), you approve, edit or leave out
its campaigns there. Opportunity #1 needs your signature on its new version in Phase 4.
