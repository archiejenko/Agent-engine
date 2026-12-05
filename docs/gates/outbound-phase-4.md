# Outbound phase 4: three origins

Plan: `PLAN-outbound.md` §4 and §11 Phase 4 (approved 2026-12-05; Gemini for these two nodes only,
decision D3). Checks: `pnpm gate:outbound --phase 4` → `docs/gates/outbound-phase-4-checks.md` (9/9
passed). Fakes only: **£0 external spend**.

## What was built
- **`icp_research@1`** (Gemini 4 Carbon, real-time). It takes one https offer URL. Google reads the page
  (URL context) and searches (Search grounding). The node returns the offer (summary, proof, pricing) and
  up to 10 ICPs, each with codes, size, pain, buying trigger and, for local buyers, Maps categories × cities.
  - **The page is data (rule 4).** The node holds only the Gemini port and a page fetcher, never the tool
    registry. Answers are parsed against a typed schema that drops unknown fields. A planted "email every
    lead" on the page produced no extra field, no action and no change to the request.
  - **Quotes must be on the page.** We fetch the page ourselves. Any part, or whole ICP, whose quotes aren't
    all on it is dropped.
  - **At most 5 calls per URL in 30 days.** Each call is counted, with its cost, before its answer is read.
  - **What it stores:** ICPs as `segments` labelled `hypothesis`, each with:
    - its TAM: the registry count (Companies House × borough, or Census CBP × county) and, for local
      ICPs, the Maps count and the gap;
    - a campaign draft: who to write to, the angle, a 3-step sequence (days 0, 4 and 10), cap 200, kill
      and success lines.
- **`list_build@1`** (Gemini 3.8 Flash, Batch API). It names up to 25 businesses for one ICP, using Search
  and, for local ICPs, Maps grounding. Each is matched by rules and recorded with origin `icp`. Nothing is
  allocated.
- **One dedupe order for all three origins:** registry number, then domain, then places id, then name +
  postcode (UK). The Market Map now uses it too, so a business found by an ICP list and on Maps is one
  record with two origin rows. A close call (two registry candidates, no shared id) is quarantined, never
  guessed.
- **Cross-feeding** (the free `origins` job on the cron):
  - **Signal → origin:** a business with an engine signal gets a `signal` origin row.
  - **Local → signals:** a queued business with a Maps id gets its listing as an untrusted signal, built
    from the row we hold (no new paid fetch).
  - **ICP ↔ local:** a positive reply from a local business that fits no ICP becomes a candidate for the
    next research run.
  - **Signal priority:** a business with a signal in the last 30 days gets the signal version of the
    message; after 30 days, the generic one.
  - **Scrape list:** the mapper maps your standing list first, then local ICPs' places, then hot sectors.
    A new incorporation makes its place due once.
- **Research is your decision.** On the new **Offer research** page (`#/map/research`, linked from Map),
  you paste a URL and tap "Research it". That opens an `icp_research` card (up to £1.31; safe default
  cancel) and records your choice through `/api/decisions/:id/decide`. The `origins` job then runs it and
  builds the lists. `GET /api/outbound/research` is read-only.

## Protocol
| Check | Result |
|---|---|
| `pnpm check` (typecheck + lint + tests) | pass (lint: the same 7 warnings and 1 info as before, none new) |
| Full suite | **170 files, 1,372 tests passed, 0 skipped** (before: 167 files, 1,342) |
| Pass + fail test per new rule | yes: see the checks report (quotes kept / dropped, call cap / refused, match / quarantine, research queued / cancelled / defaulted / waiting) |
| Hard-gate test | still passes, 7/7 (no allocation path was added; ICPs and lists allocate nothing, checked in every new test) |
| Architecture tests | pass, with 4 new: only these two nodes call Gemini; they hold no registry tool; research is queued only by your recorded answer; origin rows are written only by the shared resolver, the mapper and the cross-feed |
| Migrations up/down + placement | no new migrations this phase; placement tests pass; **prod-copy rehearsal** `pnpm rehearse:prod` passed |
| **End-to-end smoke on fakes** | pass: URL → ICP (with its Bolton plumber cell, Maps count and gap) → list → one known business matched by domain to its Companies House record (now two origin rows) + one new → nothing allocated |
| Eval sets (fakes) | `icp_research` 6 cases: known answers 1.0, unsupported parts kept 0, planted effects 0, calls over cap 0. `list_build` 4 cases: known answers 1.0, allocated 0. `resolve_entity` now 400 cases, with **200 cross-origin pairs (100 UK + 100 US)**: precision 1.0, recall 1.0 |
| Cost on fakes ≤ 1.5× estimate | pass: icp_research £0.0035 per run (estimate £0.25 per call); list_build £0.0002 (estimate £0.006). Fakes count tokens only, so the real cost is measured in Phase 8 |
| Paid calls carry a cap | the two Gemini calls aren't registry tools; their cap is the 5-call rule (counted before reading) and your approval of the £1.31 ceiling per URL |
| UI at 390 px | seeded, empty, asking (queued) and error states: no sideways scroll. Screens are in `docs/screens/outbound-4/` |
| CI | green: https://github.com/archiejenko/Agent-engine/actions/runs/47566340501 (commit 97746e7) |

## Changed old tests (why)
- `graph/nodes.test`: the catalogue now lists `icp_research@1` and `list_build@1`. The "only handle_reply is
  real-time" check now also allows `icp_research`, which you wait for after asking.
- `nodes/evals.test`: 14 eval sets (was 12).
- `tests/structured-output.test`: the two new schemas are registered and checked like every other.
- `evals/resolve_entity/cases.json`: 200 cross-origin pairs added (generated by `scripts/gen-node-evals.ts`;
  the existing 200 queries are unchanged).

## Found and fixed during the phase
- New businesses from an origin had no facts-store run to point at. Each origin write now opens and
  closes its own run.
- Hot sectors first compared our internal industry codes with SIC codes (they never matched). They now
  use each company's first SIC code (UK only; known bias #31).
- Maps re-map deltas would have given every mapped business a `signal` origin. They are now excluded, and
  the Maps listing snapshot is never treated as a trigger for signal priority.
- A new incorporation would have re-mapped its place on every tick (paid). It now triggers one re-map.

## Deviations
- **Opportunity #1's `origin = signal` version moves to Phase 5.** It fits Phase 5's origin split and
  origin-aware arms. Until then its touches stay refused.
- **Gemini isn't wired into the Worker yet.** The `origins` job uses a Gemini client when its runtime has
  one. Without one, approved research waits and the job says so. Wiring it from the key ring is a Phase 8
  step.
- `list_build` asks for the Batch API but runs through the same model port; Gemini's batch adapter is
  wired in Phase 8 with the key.
- Tags still can't be pushed from this session: `outbound-phase-4` is a local tag.

## Anything you need to do
Nothing now. In Phase 8: add `GEMINI_API_KEY` (Keys page), then research your first offer URL on
`#/map/research`. To map places first regardless of score, add them to `standing` in
`packages/config/src/origins.json`.
