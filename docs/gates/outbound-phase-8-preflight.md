# Outbound Phase 8 — preflight card

Prepared 2026-12-07. **Status: approved with changes by Archie (2026-12-07); built and tested on fakes.
Nothing has been spent.** Mapping starts only when every preflight check passes on production (Map page →
"Phase 8 preflight"). The 100-business sample is still a **second** approval after mapping.

## Archie's answer (2026-12-07) and what was built

| | Archie's decision | Built as | Evidence |
|---|---|---|---|
| A | Approve the 33 cells, budget £49.50. UK cells don't run until we hold Companies House companies for that borough (count > 0); until then the card says "waiting for CH data". US cells may run first. | `origins.json` standing list (33 cells), `mapping.json` `budget_gbp` 49.5 and a `phase8` block. A preflight (`packages/nodes/src/phase8.ts`) the `map_cells` job runs before any spend: while Phase 8 runs, it maps nothing unless every required check passes, and only the 33 cells. UK cells with no CH company in their borough are skipped before the 5 slots are filled (so US cells go first), and `map_cell` refuses them too. | `docs/gates/outbound-phase-8-preflight-checks.md` |
| B | `market_map` daily cap to £25 for Phase 8 only, back to £5 when Phase 8 ends. £20 global cap unchanged. | The first `map_cells` run in Phase 8 opens one Needs-you card, "raise market_map to S2 for Phase 8" (safe default: keep S0). Your "raise" sets S2 with an expiry. The tier goes back to S0 on its next read once Phase 8's end is recorded (the "End Phase 8" button on the Map page's Phase 8 panel, with a typed confirmation), or after 30 days at the latest. The revert raises an alert. | same |
| C | US titles: Owner (primary), President (backup); no Managing Director in the US. | `origins.json` `campaign.title_targets_by_market.US`; UK size-band pairs unchanged. | same |
| Cap | £0.04 a call, at most 3 calls / £0.12 per US business; report the actual average cost per US business at Gate A. | Already enforced (2 searches + 1 find, each capped). `usContactCost()` computes the actual figure from the cost ledger for the Gate A report. | same |

### The preflight checks (all required ones must pass on production)

1. The 33 approved standing cells are configured, and the mapping budget is £49.50 (33 × £1.50).
2. `TREG_API_TOKEN` saved (Controls → Keys).
3. Source `treg_local_business` connected (Controls → Sources).
4. The four Maps tools pinned (`pnpm integrations:pin`, hashes committed and deployed).
5. Global switch off, and `market_map`'s own switch off.
6. The own switches of all six other spending playbooks **on**: `sme_outreach`, `lead_letter`,
   `claim_site`, `lead_enrich`, `icp_research` and `list_build`. Every one is required (Archie, 2026-12-08):
   only `market_map` may run.

Shown but not required: how many cells are ready, mapped, or waiting for CH data. Waiting for CH data
doesn't fail the preflight, because US cells can run first.

**Ending Phase 8:** the panel's "End Phase 8" button asks you to type `end phase 8`. Then, in one step
(Archie, 2026-12-09), it:
- turns `market_map`'s own kill switch **ON**;
- **cancels any mapping job still running**. The run is recorded as cancelled, and what it recorded (provider
  job id, rows, cost) is kept. Its full £1.50 cap counts as spent, because we stop watching the provider's
  job. It is never resumed;
- records Phase 8's end. After that, the Phase 8 mapping config maps nothing more, even if `market_map` is
  switched back on. New mapping only runs from a newly approved plan, which replaces the Phase 8 config.

`market_map`'s temporary tier goes back to S0 at once.

**Mapping order inside the 33:** every standing cell has the same boost, so the code orders them by
registry count. US cells go in the table order below. UK cells join once their borough has CH companies.

---

*The original card follows, unchanged, for the record.*

## 0. What I found while preparing this (read first)

1. **Production holds no Companies House companies yet.** I ran a read-only count on the production facts
   database on 2026-12-07: `entities` has 0 rows. The Greater Manchester universe (Phase 1 ingestion) has
   not been loaded into production. Without it:
   - every UK cell's registry count is 0, so the mapper would map the **US cells first**;
   - no UK Maps row can be matched to a company, so every UK row is unmatched. UK free-mail is dropped, and
     nothing UK reaches email or letter routing.

   Gate A's UK figures (coverage, Companies House match rate) would be meaningless. **Loading the universe
   into production is precondition 1.**
2. **Production doesn't have the outbound tables yet** (`market_cells` is missing). The outbound migrations
   reach production with the next deploy (GitHub "Deploy" workflow; `cf:deploy` runs `rehearse:prod` first).
   That is precondition 2.
3. **The default spend caps make mapping slow.** Every mapping call reserves its full £1.50 cap against:
   - `market_map`'s daily cap: £5, the S0 default (`infra.json`);
   - the global daily cap: £20.

   That's **3 cells a day**, so 33 cells would take 11 days. Raising `market_map` to a spend tier needs your
   recorded approval (rule 14). See decision B.

## 1. Preconditions (yours; I can't do these from a cloud session)

| # | What | Where |
|---|---|---|
| 1 | Load the GM universe into production (Phase 1 steps 1–3) | `docs/runbooks/phase1-ingestion.md` |
| 2 | Deploy this branch (applies the outbound migrations) | GitHub → Actions → Deploy |
| 3 | Save the keys: `TREG_API_TOKEN` now; `NEVERBOUNCE_API_KEY` and `GEMINI_API_KEY` before the sample | Controls → Keys (`docs/runbooks/keys.md`) |
| 4 | Pin the treg tools (all are `schema_sha256: null`, so dry runs only) | `pnpm integrations:pin`, then commit the hashes |
| 5 | Connect the source `treg_local_business` (and later `treg_people`, `neverbounce`) | Controls → Sources |
| 6 | Turn ON the own switch of every other spending playbook: `sme_outreach`, `lead_enrich`, `lead_letter`, `icp_research`, `list_build`, `claim_site`. **Then** turn the global switch off, so only `market_map` can spend | Controls → Kill switches |

No Smartlead key is saved, so no email can go out in Phase 8 whatever the switches say. Step 6 makes
that a second, independent stop.

## 2. The mapping run (approval A)

**Budget: £50 in total** (`mapping.json` `budget_gbp`). A cell whose £1.50 cap would take spend past what's
left is refused before any call.

**Per cell:**
- cap **£1.50**, sent to treg as `X-Treg-Route-Max-Cost` (£1.50 ≈ $1.90);
- at most **900 rows** (`total_limit_max`);
- price $0.0019 per row with an email; rows without one are free;
- the most one cell can really cost is 900 × $0.0019 = $1.71 ≈ £1.35.

**Cells: 33 at most.** 33 × £1.50 = £49.50, so the run stays under £50 **even if every cell hits its
cap**. Expected real cost: £15–£35 (many rows have no email).

**Order.** The code maps cells in this order:
1. your standing list;
2. researched ICPs and hot sectors;
3. the most registered businesses first;
4. at most 5 cells per cron tick.

I propose the 33 cells below as your **standing list** (`origins.json` → `local_lists.standing`; a config
version you sign). Within the list, the code orders cells by registry count.

**UK, 21 cells:** 7 trades × 3 boroughs.
- Trades (the best `web_build` fit: owner-run, often without a site): Plumber, Electrician, Builder,
  Roofing contractor, Painter and decorator, Joiner, Landscaper.
- Boroughs: Manchester (E08000003), Stockport (E08000007), Bolton (E08000001).
- UK registry counts don't exist until precondition 1, so the UK order within the list follows them once
  loaded.
- Gate A's single-cell funnel uses **Plumber × Manchester**.

**US, 12 cells:** 6 trades × Hillsborough and Pinellas, in Census CBP 2023 order (counts are businesses in
the NAICS codes):

| # | Cell | Registry count |
|---|---|---|
| 1 | Builder × Hillsborough | 812 |
| 2 | Plumber × Hillsborough | 631 |
| 3 | Builder × Pinellas | 608 |
| 4 | Landscaper × Hillsborough | 585 |
| 5 | Plumber × Pinellas | 486 |
| 6 | Landscaper × Pinellas | 475 |
| 7 | Electrician × Hillsborough | 388 |
| 8 | Electrician × Pinellas | 302 |
| 9 | Painter and decorator × Hillsborough | 284 |
| 10 | Painter and decorator × Pinellas | 166 |
| 11 | Roofing contractor × Hillsborough | 142 |
| 12 | Roofing contractor × Pinellas | 76 |

Joiner (210 and 156 businesses) is left out in the US only to keep the run at 33 cells; it can replace
any row above.

**After the 33**, the code would carry on with other unmapped cells by registry count until the £50 is
used. To stop exactly at the 33, I'd also set `budget_gbp` to £49.50 (33 × £1.50). **Recommended**: it
makes the 33 the whole run.

## 3. Decisions on this card

| | Decision | Options | Recommended | Safe default |
|---|---|---|---|---|
| A | Approve the mapping run | the 33 cells above as the standing list, budget £49.50 / edit the list / no | the 33, £49.50 | no (nothing is spent) |
| B | `market_map` spend tier for Phase 8 | stay S0 (£5/day: about 11 days) / **S2 (£25/day)**, still held by the £20 global cap: about 13 cells/day, 3 days | S2 for Phase 8 only, back to S0 after Gate A | S0 |
| C | Who to look for in the US (bias #50 fix) | the default titles (Owner, then Managing Director) / other | default | default |

## 4. The 100-business sample (approval 2, after mapping; criteria only)

Chosen in code (hash order, no model) from the mapped cells:

1. **Eligible only:**
   - offer fit `web_build` (no website);
   - routing says email:
     - UK: matched limited company, business-controlled address;
     - US: the address the business publishes, or its own domain.
   - never suppressed, never contacted in the last 90 days, never the holdout, never synthetic.
2. **Mix:**
   - 50 from **Plumber × Manchester**. If it has fewer eligible, the rest come from Manchester's other
     trades by registry count.
   - 25 from the other UK cells.
   - 25 US, with at least 5 that have their own domain, so the bias #50 lookup is measured.
3. **Spend cap £10** for the whole sample:
   - `lead_enrich`'s daily cap at S0 is £5, so the sample runs over 2 days, or in one day at S1 (£10, your
     recorded approval).
   - Worst case per business:
     - UK: £0.08 (two directors);
     - US: £0.12 (two title searches plus one finder call; known bias #54);
     - plus NeverBounce.
   - The cap is what stops it: hitting it pauses the queue and alerts you (guardrail 6).
   - Plan estimate ≈ £3.50.
4. **Nothing is sent:** no Smartlead key, and `sme_outreach` stays switched off. Sends are Phase 9.

## 5. What Gate A will report (after both runs)

- cells mapped and cost per cell;
- coverage against the registry;
- UK Companies House match rate;
- free-mail and sole-trader shares;
- offer-fit counts;
- overlap between origins in the same cells;
- the per-origin funnel to "sendable" on Plumber × Manchester, with cost per sendable lead;
- (new) the US named-lookup hit rate and real cost per US business.
