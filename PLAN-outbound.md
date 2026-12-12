---
type: plan
status: approved 2026-12-05 (D1–D9 yes; D6 and Local Falcon changes below); building phase by phase
date: 2026-12-05
branch: claude/outbound-engine-overhaul-gjxc6p
replaces: the single-playbook outreach flow (sme_outreach as the main path); slots into v4 Phase 3 nodes, integrations I2/I3 and cockpit M1/M2
phases: 1 Foundations, 2 Market Map, 3 Plan + hard gate, 4 Three origins, 5 Send rules + offers, 6 Send and reply, 7 Cockpit + end to end, 8 LIVE pilot (stop), 9 LIVE sends (stop)
---

# Outbound engine overhaul

**What this gives you.** The engine maps every small business in a place by industry, works out where
the money is, and hands you one plan card: "these campaigns, these cells, this many leads, this cost,
this payback". You approve, edit or reject each campaign. Nothing outside an approved campaign is ever
enriched, written to or contacted, and that is enforced in code, not by prompts. Three ways of finding
leads (from a URL, from signals, from Google Maps listings) feed one database, one CRM and one send
path.

**What this document is.** The design, what changes in the existing plans, the phases with their files,
tests and costs, the conflicts I found with existing rules, and the decisions I need from you. No code
has been written.

---

## 0. Read this first

### 0.1 Where the code actually is (the base branch)

Your prompt points at files that live on two branches that aren't merged into the default branch
(`claude/nifty-curie-91l1nq` @ `2463a7f`):

| Branch | What's on it | Merged? |
|---|---|---|
| `claude/agent-engine-integrations-plan-ubjrgs` (24 commits) | Integrations plan, I1, I2 (Exa); v4 Phases 3, 4, 4b, 4c, 5 + follow-up: `@ae/nodes`, Batch API, Smartlead (I3) with webhooks and queued-lead pull, opportunity compiler, sales links, P&L, bandit, autonomy ladder with the S2 lock. Core migrations `0035`–`0039`. | No |
| `claude/prod-first-load` (9 commits, includes PR #4) | Agent Engine OS M0 + M0b (shell, live feed, `agent_actions`, sector/place on `businesses` with SIC 2007 / NAICS 2022, Census fixtures), the Missions plan (M1/M2), `prod:first-load`. Facts `0006`, telemetry `0005`. | No |

They don't share migration numbers, but a trial merge shows **12 text conflicts** (export lists in
`index.ts` files, `app.ts`, `storage.ts`, `sql-storage.ts`, the storage test suite, `package.json`,
`decisions.md`, `known-biases.md`). All look mechanical.

**Recommendation (decision D1):** Phase 1 starts by merging both branches into this one, resolving the
12 conflicts, and running the full suite before anything new is written. The alternative is that you
merge PRs #4 and the integrations branch first and I branch from that tip. Either way, new migrations
start at **core `0040`, facts `0007`, telemetry `0006`**.

Also: the last progress line on the integrations branch says **"New phases PAUSED (Archie): next work
is only what the live cutover needs."** I read this prompt as lifting that pause for this overhaul.
I'll record that in `docs/decisions.md` when you approve.

### 0.2 Already built, so reused rather than rebuilt

Several things the prompt asks for exist already (on the integrations branch). The phases below wire
them into the new flow instead of building them again:

| Prompt asks for | Already there | What this plan adds |
|---|---|---|
| I1 follow-ups: effect-record every `max_cost_gbp` tool; send accepts `paid_own_use` | **Done** in I2 (Archie's fixes 1 and 2, gate 13/13) | A test per new paid tool (treg, NeverBounce, Gemini) that it's effect-recorded |
| Smartlead (I3): one-step campaign per inbox, tracking off, webhooks, suppression sync, queued-lead pull | **Done** in v4 Phase 3 (checks 8a–8d), inbox ↔ Smartlead screen in Phase 4 | `origin`, `contact_id`, `offer_id` on what it sends; named-person sends; capacity numbers for the plan |
| Circuit breakers (bounce, complaint, opt-out spikes) | Built (core `0034`, Phase 3/4), incl. hostile replies counted as complaints and the weekly Postmaster card | A "live before first real send" check in Phase 9's preflight |
| First 50 real sends approved individually (D1), S2 lock | Built (Phase 5 follow-up) | Per origin × offer S2 criteria |
| Bandit, 10% floor until 30 sends, holdout untouched | Built (Phase 5) | Arms now include origin; the 40/30/30 origin split on top |
| `comply@1` with `us_*` CAN-SPAM checks | Four US checks exist and pass their evals | The missing rules (working opt-out honoured ≤ 10 business days, physical address on every follow-up, accurate subject) as a full `us@2` pack |
| `businesses`, `external_ids`, `contacts` (with `recipient_type`, `email_verified`), `signals`, `sources`, `briefs` | Built (v4 Phase 1) | New columns (§5), new sources |
| Sector + place on every business (SIC 2007 / NAICS 2022, LAD / county FIPS) | Built (OS M0b) | `market_cells` keys reuse exactly this |

### 0.3 Conflicts with existing rules that you must rule on

These are the stop-conditions your protocol names ("conflicts with CLAUDE.md or an existing rule").
I've put them before the build so none of them stops a phase later.

1. **Google Maps data (biggest one).** treg's Local Business scrape is **MapsData**
   (`mapsdata.web.scrape.job.start`), which scrapes Google Maps. Two approved rules say otherwise:
   - integrations decision 1 (2026-12-01): "No Google Maps scrapers… Google data comes from the
     official Places API";
   - PLAN.md amendment 3: Google Places data is kept as `place_id` only.

   Your prompt asks for exactly this source, so I read it as overriding both, but I need you to say so
   explicitly (D2). My recommendation for how to hold the data is in §3.4: keep `place_id` and the
   facts we need as claims, keep no review text or reviewer names, drop personal mailboxes of
   unapproved businesses, and purge unapproved rows after 12 months.
2. **A second model provider.** `icp_research` and `list_build` use Gemini. CLAUDE.md §2: "playbooks
   call the Claude API directly through the `ModelClient` port", and every non-urgent call uses "the
   Batch API with prompt caching" (written for Anthropic). Gemini would come in behind the same
   `ModelClient` port, with its own Batch adapter. It needs your yes and a decisions-log entry (D3).
   (`GEMINI_API_KEY` is already a variable name in this cloud environment; I never read it.)
3. **Named-person emails and UK GDPR.** Today `checkSend` allows role addresses only (`info@`,
   `hello@`…). PECR allows named work emails at corporate subscribers, but UK GDPR still applies to the
   person: an LIA, and telling them where we got their data (Article 14) within a month. v3 rule:
   "no new legal/privacy features". A one-line privacy notice link in the footer is arguably that.
   **Recommendation (D4):** add the line ("How we got your details: <link>") as part of the
   code-appended footer, the page being a static page you write. Needs your yes because it touches
   the public-routes rule (a new public page) and the v3 rule.
4. **The reply agent answering by itself.** The prompt says the reply agent answers questions and
   sends booking/checkout links with your approval only for pricing exceptions. Today `post_reply` is
   L0 (drafts only), and autonomy is per node, per opportunity, earned on the ladder (rule 14 for the
   top rung). **Recommendation (D5):** classification is automatic within 5 minutes (as asked);
   *sending* a reply is a node on the same ladder, starting at D1 (you approve each reply draft, one
   tap), climbing to S2 under the same lock as cold sends. Pricing exceptions always come to you.
5. **treg's own terms.** treg §07 forbids using *treg* to "send spam or bulk unsolicited email". We
   don't send through treg (Smartlead sends), and every send passes PECR/CAN-SPAM rules, so I read
   this as fine. treg's terms set **no retention period of their own**; §05 passes through the
   upstream provider's terms (MapsData's, and Google's behind it). I couldn't read MapsData's terms
   (`mapsdata.ai` isn't allowlisted). Phase 1 reads them first-hand before the `retention` value is
   fixed (§3.4).

### 0.4 What the docs said (read first-hand on 2026-12-05)

| Item | Finding | Source |
|---|---|---|
| treg Local Business scrape | `mapsdata.web.scrape.job.start` (POST, async: `…job.status` every ~60 s, `…job.results` gives a signed CSV link valid 15 min). **$0.0019 per lead row with an email; rows without an email are free.** The hold is `total_limit` credits, settled on the finished job's `email_count`, never more. A cancelled job bills rows delivered; a failed one is free. Countries `us`, `ca`, `uk`, `au`; up to 50 `{city, state}` per job; 1–3 Maps categories; `max_emails_per_company` (default 5, each billed), `limit_basis` `emails` or `rows`, `include_variants` (default on). **Takes an `Idempotency-Key`.** A free `…job.validate` dry run exists. Limits: 10 scrape submissions a minute. | treg catalog `GET /catalog/endpoints/mapsdata.web.scrape.job.start`, verified by treg 2026-11-29 |
| The "$0.08 report" | **Not one endpoint.** It's ~10 calls: socials (FB $0.0015, IG/YouTube ~$0.0009), reviews ($0.00014/page), Meta ads ($0.0012), Google ads, web search ($0.00015), and **Local Falcon rank at 9 points ($0.0064 each ≈ $0.058, most of the cost)**. We build it as a `report` node of capped calls. | treg.to/local-business |
| treg call mechanics | One token in `X-Treg-Token`. `X-Treg-Route-Max-Cost` caps a call (402 `route_max_cost` if over). `Idempotency-Key` on any call: a repeat within 24 h returns the stored answer at $0. Cache hits cost 10%. People tools can answer 451 `opted_out` (not charged, don't retry). | treg.to/skill.md, /docs |
| treg people finders | `treg.people.email.find` (routed, $0.00095–$0.2178 per hit across 34 providers, misses free; `_treg.domain_match`, `X-Treg-Route-Domain-Match: strict`). treg itself says a found email is "best match, not confirmed: verify it before anyone sends to it". | catalog |
| Result columns of the scrape (is `place_id` in the CSV?) | **[unconfirmed]**: the CSV columns are documented on mapsdata.ai only. Phase 1 confirms; if there's no place id, dedupe falls back to name + postcode and one `treg.google.serp.maps` call per ambiguous row | — |
| NeverBounce | `GET https://api.neverbounce.com/v4.2/single/check?key=…&email=…` (key **in the query string**: the adapter must never log the URL). Results `valid`, `invalid`, `disposable`, `catchall`, `unknown`; `credits_info` returns credits used; a `timeout` turns slow checks into `unknown`. | developers.neverbounce.com (v4.2) |
| NeverBounce price | **[search]** pay-as-you-go from **$8 per 1,000 ($0.008/check)**, cheaper at volume; credits reportedly expire after 12 months. The official pricing page refused automated fetches (site 403). | third-party summaries ([activepieces](https://www.activepieces.com/blog/neverbounce-pricing-in-2026-credits-plans-costs), [emelia](https://emelia.io/hub/neverbounce-preise)); confirm on neverbounce.com |
| `gemini-4-carbon` | Stable ID confirmed, updated Nov 2026, not on the free tier. Standard **$4.00 in / $20.00 out per 1M tokens** (thinking billed as output), Batch/Flex $2/$10. Implicit caching only (no explicit cache). URL context (≤ 20 URLs a request; fetched pages bill as input tokens), Search and Maps grounding: 5,000 free a month shared across Gemini 3+, then **$14 per 1,000** queries, Search capped at 1,500/day. | ai.google.dev model + pricing pages |
| `gemini-3.8-flash` | Stable ID confirmed. Standard **$0.75 / $3.75** per 1M through 31 Dec 2026, **doubling to $1.50 / $7.50 on 1 Jan 2027**; Batch $0.375 / $1.875 (then $0.75 / $3.75). Search + Maps grounding supported; batch requests can carry tools. | same |
| "Carbon's price stepped up on 1 Dec" | **Not shown** on Google's pages today: Carbon has one price. The dated step is Flash's, on **1 Jan 2027**. (`gemini-4-argon` routes to Carbon at Carbon rates from 15 Dec.) I use the page's prices and record each call's real cost from its token counts. | same |
| Maps grounding terms | Sources must be shown with Google Maps attribution wherever grounded output is displayed; Google Maps legal notices apply | maps-grounding page |
| Census CBP | **Not in the committed fixtures.** The Census files committed on `prod-first-load` are counties, ZCTA→county and the NAICS list. County Business Patterns (establishments by county × NAICS) needs one more file, downloaded by hand like the ONS file (D8). | repo |

---

## 1. How it fits the existing plans (what moves, merges or is dropped)

Nothing is removed from any existing track. Everything writes to the same tables.

### v4 (PLAN.md)

| v4 item | Change | Why |
|---|---|---|
| Opportunity = Problem × Segment × Route × Channel | **Kept.** A campaign *is* an opportunity, with `origin`, `offer_id`, `offer_research_id`, `segment_id` and a lead allocation | One concept, one lifecycle, one P&L |
| Opportunity #1 (GM Ltd websites, signal-led) | **Kept as is**, becomes the first `origin = signal` campaign; its signed config migrates by adding `origin` and an allocation (a new version you sign) | Already signed and smoke-tested |
| Phase 3 nodes (`enrich`, `resolve_entity`, `brief`, `write_message`, `verify`, `comply`, `send`, `handle_reply`, `measure`) | **Extended**, not replaced: new `map_cell`, `contacts_find`, `verify_email`, `report`, `next_best_offer`, `icp_research`, `list_build`, `plan_generate`; the gate (`allocation_gate`) sits in front of every paid or outbound node | Same node contract, evals and compiler rules |
| Phase 5 bandit + portfolio allocator | **Merged**: arms gain `origin`; a new origin-split layer (40/30/30, rolls unused share) sits between the portfolio split and the within-campaign bandit | Prompt §7 |
| Phase 6 (UK pack complete → Florida pack) | **Moved partly earlier**: the US CAN-SPAM pack (`us@2`) moves into outbound Phase 5; the US pilot metro (D7, recommended in Florida) uses it. Sunbiz/EDGAR/SAM sources stay in v4 Phase 6 | The map needs US cells before Phase 6 |
| Phase 6 Google Places (`google_places_us`, id-only) | **Superseded for mapping** by treg/MapsData if you approve D2. The Places source stays registered and unused | Prompt §1, §12 |
| Phase 7 (spawn rules, internal x402) | Unchanged. "Candidate ICP from an unmatched positive reply" (§4.4) is a narrow spawn rule and lands here early | — |
| `sme_outreach` hand-built path | **Kept as the fallback** (as v4 Phase 4 decided), no longer the main path. `sme_letter` becomes the letter channel for free-mail / sole-trader / unmatched UK rows | Prompt "replaces the old single-playbook flow" |
| Role-address-only rule in `checkSend` | **Replaced** by §6's subscriber-type rule (guardrail change, CODEOWNERS) | Prompt §5 |

### Integrations plan

| Item | Change |
|---|---|
| I1 (MCP/REST port, `integrations.json`, pinning, keys) | Reused. treg, NeverBounce and Gemini are added to `integrations.json` with schema pinning (treg: the catalog endpoint's `input` block is pinned by hash; NeverBounce: REST, response-shape drift via the source registry) |
| I1 follow-ups | Already done (I2). Re-tested for every new paid tool |
| I2 Apify | **Unchanged and still Actor-by-Actor.** Exa unchanged |
| I2 decision 1 "no Google Maps scrapers" | **Overridden for treg/MapsData only**, if you approve D2. Apify Maps Actors stay refused |
| I3 Smartlead | Built; extended for named-person sends, `origin`/`contact_id`/`offer_id`, and capacity reporting |
| I4 GitHub, I5 x402 buyer | Unchanged, not in this plan |

### Cockpit (Missions plan M1/M2, OS shell)

| Item | Change |
|---|---|
| M1 Command (headline, KPIs, radar, needs-you, agents at work) | **Merged into outbound Phase 7**: the radar's sector wedges read the same `businesses.sector`; Needs you gains the plan card and batched campaign cards |
| M2 Mission page | **Merged into Phase 7**: Missions = campaigns; the six-step flow becomes the funnel TAM → mapped → approved → resolved → contact found → valid → sent → replied → positive → paid, with cost per step |
| Map tab (placeholder in M0) | **Built in outbound Phase 2** (heatmap + cell sheet). v4 §7 `ProblemMap` folds into it |
| Agents tab | Unchanged (later) |
| CRM (`entity_id`) | **Moved to `business_id`** in Phase 1 (US rows appear); still no CRM table |

---

## 2. The design in one picture

```
            ┌───────── origins (all write the same tables, with origin + source_id) ─────────┐
 URL ─► icp_research ─► ICP segments ─► list_build ─┐                                        │
 CH change feed / signals (existing detectors) ─────┼─► resolve_entity ─► businesses          │
 Maps category × area ─► map_cell (treg) ───────────┘    (dedupe, quarantine)  external_ids   │
                                                                                contacts      │
 market_cells (counts, coverage, densities, offer fit, burn) ◄── derived ──── signals          │
          │                                                                     claims→facts   │
          ▼                                                                                   │
 plan_generate ─► ONE plan card (campaign cards) ─► you approve ─► campaign_allocations ◄──────┘
                                                                   (lead-burn ledger)
          ┌────────────────────────── allocation_gate (guardrail, in code) ──────────────────────┐
          ▼                                                                                       │
 pull queue (next 7 days, sized by inbox capacity) ─► contacts_find ─► verify_email (NeverBounce)  │
   ─► comply (pre-check) ─► report (treg, ~$0.08) ─► next_best_offer ─► brief ─► write_message     │
   ─► verify (claim check) ─► comply ─► send (Smartlead | sme_letter) ─► handle_reply ─► CRM       │
          └──────────────────────────────────────────────────────────────────────────────────────┘
```

---

## 3. Market Map engine

### 3.1 `market_cells` (core, new)

One row per `market × region × category` and per mapping run's latest state (history kept in
`market_cell_runs`).

| Group | Columns |
|---|---|
| Keys | `cell_id` (deterministic: `<market>:<region_code>:<maps_category_slug>`), `market` (UK\|US), `region_code` (UK LAD `E08…` / US county FIPS), `region_name`, `maps_category`, `sic_codes` (json, via crosswalk), `naics_codes` (json) |
| Counts | `registry_count` (CH active non-dormant by SIC × LAD, excluding 99999 and non-trading; Census CBP establishments by county × NAICS), `registry_source`, `registry_as_of`, `treg_rows`, `treg_with_email`, `coverage` (= `treg_rows / registry_count`, null when registry is 0) |
| Signal densities (shares of `treg_rows`) | `no_website`, `rating_lt_4`, `rating_4_45`, `rating_gte_45`, `reviews_lt_10`, `reviews_10_50`, `reviews_gt_50`, `google_ads`, `meta_ads`, `low_reply_rate`, `low_rank` (the last four are filled lazily, from reports, and show "n" alongside) |
| UK reachability | `ch_match_rate`, `corporate_share`, `free_mail_share`, `sole_trader_share` (letter-eligible) |
| Offer fit | `offer_fit` (json: `offer_id → count` of businesses whose signals trigger it) |
| Burn (derived at read time, never stored as truth) | `mapped`, `approved`, `contacted`, `cooling_down`, `opted_out`, `never_contacted` |
| Run | `mapped_at`, `cost_gbp`, `source_ids` (json), `run_id`, `synthetic` |

Burn is computed in code from `campaign_allocations`, `touches`, `suppressions` and the cooldown, so it
can't drift from what happened. The panel caches it 60 s.

### 3.2 Config

- `packages/config/src/maps-categories.json`: Maps category ↔ SIC 2007 ↔ NAICS 2022 crosswalk, with the
  20 pilot categories flagged. Zod-checked against `ch-sic-codes.json` and `naics-2022.json`.
- `packages/config/src/mapping.json`: pilot cells, `max_cost_gbp` per cell, mapping budget (£50),
  re-map interval (30 days), `max_emails_per_company: 1`, `limit_basis: "rows"`, `include_variants:
  false` (variants would leak neighbouring trades into a cell).
- UK places: MapsData takes cities, not boroughs. A GM cell is queried by its borough's town name, and
  every returned row is **re-placed by its postcode** (ONS lookup, as today) into its real LAD. Rows
  landing outside the cell's LAD count for their own cell. Known bias, logged.

### 3.3 The mapper job

- `map_cell@1` node, deterministic, **no model** (in the "can't reach the model port" test).
- Per cell: `job.validate` (free) → reserve `max_cost_gbp` on `BudgetObject` → `job.start` with
  `Idempotency-Key = effect key` and `total_limit` set so the provider's own hold ≤ our cap → poll →
  fetch CSV → parse with a strict parser (unknown columns dropped before anything is stored) → settle
  the real cost from `email_count`.
- Effect-recorded (rule 17): a crash after `job.start` never starts a second job; resume polls the
  recorded job id.
- **During mapping, never:** people finders, NeverBounce, reports, per-business model calls. Enforced:
  `map_cell` declares its tool allowlist, and the compiler refuses anything else in a mapping graph.
- Monthly re-map of mapped cells. Deltas become `signals`: `new_business`, `lost_website`,
  `started_ads`, `stopped_ads`, `rating_change`, `rank_change` (rank only where a report exists).
- New incorporations in a cell's SIC codes (signal origin) raise the cell's re-map priority (§4.4).

### 3.4 What a scraped row becomes (and what's never kept)

| Row field | Stored as | Notes |
|---|---|---|
| place id (if present) | `external_ids(scheme='places_id')` | |
| name, address, postcode, phone, website domain, category | `businesses` (+ claims, lane `paid_own_use`, tier 4, method `api`) | Resolved first (§4.5) |
| rating, review count, has website | claims → facts | Densities read facts, not raw rows |
| email | `contacts` with provenance (`source_id=treg_local_business`, tool id, provider `mapsdata`, `fetched_at`) | **Recommendation:** for rows that are free-mail or (UK) unmatched / sole-trader, keep a `has_email` + `free_mail` flag only and drop the address: they can never be emailed (§6), so we shouldn't hold them |
| review text, reviewer names, owner names | **never stored** (dropped by the parser) | Personal data we don't need |

- Source `treg_local_business`: kind `vendor`, lane `paid_own_use`, tier 4, `retention: full` but with
  `retain_days` (new field). **Recommendation:** 365 days for businesses never approved into a
  campaign, then a purge job deletes their contacts and raw fetch bodies (claims stay append-only but
  are withdrawn by run). Final value set after reading MapsData's terms in Phase 1.
- All rows dormant: CRM stage `mapped` until a campaign allocation includes them.

### 3.5 Pilot

- Greater Manchester (10 boroughs) + **one US metro** (D7; recommend **Tampa Bay: Hillsborough +
  Pinellas counties**, inside Florida, v4's first US state).
- ~20 categories (my starting list for you to edit: plumber, electrician, roofer, builder, joiner,
  painter & decorator, landscaper, cleaner, locksmith, dentist, physiotherapist, beauty salon,
  hairdresser, barber, gym, café, restaurant, accountant, estate agent, car repair).
- **Cost:** see §10. GM alone ≈ 200 cells; at `max_emails_per_company: 1` I estimate **£25–£60** for
  GM, so the £50 budget likely covers GM + about half the categories in the US metro. The mapper maps
  in priority order and stops at the budget, and the Gate A report says which cells are unmapped.
  Expansion is your call.

---

## 4. Three origins, one database

### 4.1 Common rules

- Every row written by any origin carries `source_id` and `origin` (`icp | signal | local`):
  `businesses` (first found by, in a new `business_origins` table: `business_id, origin, source_id,
  first_seen_at, run_id`, one row per origin that found it), `external_ids`, `contacts`, `signals`,
  `briefs`, `claims`. **`lane` is never reused for this.**
- One business record however many origins find it.

### 4.2 `icp` (proactive, input = a URL)

- `offer_research` row per URL.
- `icp_research@1` (**gemini-4-carbon**, URL context + Search grounding, ≤ 5 calls per URL, cost
  recorded per call from token counts). Output, schema-validated:
  - offer summary, proof, pricing (each with evidence quotes found in the fetched page, or dropped:
    same evidence-span rule as `llm_extract`);
  - up to 10 ICPs: industry (SIC/NAICS), size band, market/region, pain, buying trigger, evidence
    quotes, and Maps categories × cities when the buyer is a local business.
  - The page is **untrusted input** (rule 4): it's passed as data with no tools beyond URL context
    and Search, and the output is a typed object, never instructions.
- ICPs are `segments` rows with `offer_research_id`, labelled `hypothesis`.
- TAM per ICP: `registry_count` from CH/CBP. For local ICPs also the treg count from `market_cells`,
  and the gap. Both shown; neither picked.
- Campaign compiler (deterministic, extends v4's): one opportunity per ICP with title targets
  (primary/backup), angle, 3–4 step sequence (engine-owned follow-ups, never a Smartlead sequence),
  cap, kill rule, success line.
- `list_build@1` (**gemini-3.8-flash**, Search + Maps grounding, Batch where possible): candidate
  company + domain → `resolve_entity` before anything else. Only name, domain, place id kept from
  Maps-grounded output.

### 4.3 `signal` (reactive)

The existing detectors, unchanged (`detect_signal`, CH change feed, website facts).

### 4.4 `local` (treg)

- Scrapes by Maps category × area from three lists: ICPs whose buyer is local, the signal track's hot
  sectors (most signals in the last 30 days), and a standing list you approve (config).
- Cross-feeding:
  - **local → signals:** treg facts become signal rows for any business with a places id, whatever
    origin found it, fetched lazily (only when the business is in the 7-day send queue).
  - **signal → local:** CH matching gives local UK rows company type and active directors; new
    incorporations in a category bump that cell's re-map.
  - **icp ↔ local:** ICP categories feed scrapes; a local business that matches no ICP but replies
    positively writes a `candidate_icp` row for the next `icp_research` run (no model call at reply
    time).
- **Signal priority:** if a business had a signal in the last 30 days, the signal-version message
  replaces the generic one (a deterministic choice in `write_message`'s input builder).

### 4.5 Dedupe and resolution (deterministic)

Order: registry ID → domain → places id → name + postcode (UK) / name + address (US). Ambiguous (two or
more candidates within the score margin, no shared hard ID) → `quarantine`; the existing
`resolve_adjudicate` (model) only on structured candidate data. Golden set extended with 100 local-row
pairs (UK) and 100 (US).

---

## 5. Schema (migrations numbered after the merge)

| File | Store | Change |
|---|---|---|
| `core/0040_outbound_offers.sql` | core | `offers` (`offer_id` PK in web_build, marketing, video, reputation, sales_systems; `trigger_signals` json; `price_gbp`, `price_usd`; `cost_to_serve_gbp`; `fulfilment_ready` 0/1; `daily_fulfilment_cap`; `version`, `config_hash`); `offer_research` (`offer_research_id`, `url`, `fetched_at`, `summary`, `proof`, `pricing`, `model`, `cost_gbp`, `status`, `synthetic`) |
| `core/0041_outbound_cells.sql` | core | `market_cells`, `market_cell_runs`, `plan_proposals` (`plan_id`, `inputs_hash`, `campaigns` json, `decision_id`, `status`), `cell_rejections` (`cell_id`, `offer_id`, `rejected_at`, `data_hash`: the 30-day rule) |
| `core/0042_outbound_allocations.sql` | core | `campaign_allocations` (lead-burn ledger: `opportunity_id`, `version`, `business_id`, `cell_id`, `origin`, `state` in `approved|queued|enriched|held|sent|cooling|released|exhausted`, `approval_id` NOT NULL, `approved_at`, `updated_at`; PK (`opportunity_id`, `business_id`)); `allocation_events` (append-only, trigger-protected) |
| `core/0043_outbound_touches.sql` | core | `touches` + `origin`, `contact_id` (CHECK: required when the contact kind is named person, enforced in code too), `offer_id`, `signal_ids`, `source_ids`, `lia_ref`; `opportunities` + `origin`, `offer_id`, `offer_research_id`; `inboxes` + `provider`, `warmup_day`, `health_reason` |
| `core/0044_outbound_customers.sql` | core | `cross_sell_log` (`business_id`, `offer_id`, `touched_at`) for the 60-day rule; `candidate_icps` |
| `facts/0007_outbound_facts.sql` | facts | `business_origins`; `contacts` + `provider`, `tool_id`, `verified_at`, `verify_result` (raw NeverBounce code); `sources` + `retain_days` |
| `telemetry/0006_outbound_audit.sql` | telemetry | `audit_log` + `lia_ref`, `origin`, `cell_id` |

`cost_events` (core) gains `origin`, `cell_id`, `campaign_id` (= opportunity), `node_id` in
`0043`. Every migration has a down file, a placement entry and a placement test, and is rehearsed on a
copy of prod D1. **Opportunity config schema** (contracts) gains `origin`, `title_targets` (primary,
backup), `lead_allocation` (cells → counts), `offer_id`, `stage_gate` (200-send test, pass/kill
rules, spend cap). CRM stage `mapped` is derived (no column).

---

## 6. Send rules (replace the role-address-only rule)

New checks in `packages/guardrails/src/comply.ts` + `market-packs.json` (`uk@2`, `us@2`), each with
a pass and a fail case in `evals/comply`:

**UK (`uk@2`)**
- `uk_named_email_corporate`: a named work email is allowed only when the business is CH-matched with
  a corporate type (Ltd, PLC, LLP, Scottish partnership) and the address is on the business's own
  domain.
- `uk_free_mail_blocked`: gmail, googlemail, outlook, hotmail, live, msn, yahoo, ymail, icloud, me,
  mac, aol, btinternet, sky, virginmedia, talktalk… (config list) never emailed.
- `uk_unmatched_blocked`: sole traders, ordinary partnerships, unmatched businesses never emailed.
- Routing (not comply): those go to `sme_letter` if the campaign allows letters, else `held`.

**US (`us@2`, CAN-SPAM)**: physical postal address in every email (first and follow-ups); working
opt-out, honoured at once (and the 10-business-day maximum tested as a hard ceiling on the
suppression path); accurate From/Reply-To; subject not deceptive; identified as an ad; no harvested
addresses.

**Every named-person send** needs `kind = named_person`, `email_verified = valid`, provenance
(`source_id`, `tool_id`, `fetched_at`), and an `lia_ref` on its `audit_log` row (basis `corporate_b2b`).

**Unchanged:** suppression (address, domain, business), 90-day cooldown per business across all offers
and origins, attempt caps, sender identity, opt-out and trading disclosures appended by code.

---

## 7. Hard gate and the lead-burn ledger (guardrail layer)

- `packages/guardrails/src/allocation-gate.ts`: `assertAllocated(storage, {business_id, opportunity_id,
  action})` for `action ∈ {enrich, report, verify_email, contacts_find, write, letter, send}`. It reads
  `campaign_allocations` and refuses unless the row exists, its `approval_id` resolves to an
  `owner_approvals` row for that opportunity version, and the state allows the action.
- Called in **three places**, so one missing call doesn't open a hole: (1) the tool registry, for every
  tool tagged `requires_allocation` (all treg per-business tools, NeverBounce, `send_email`, letter
  batch); (2) the graph compiler, which refuses a graph whose paid/outbound node isn't preceded by
  `allocation_gate`; (3) `send` at send time (the burn check: over-allocation refused and raised as one
  exception decision).
- Agents can't write `campaign_allocations`: only `plan.decide` (your approval through
  `/api/decisions/:id/decide`) creates rows; the architecture test covers it (rule 14).
- Kill switch semantics unchanged: dry run while on.
- **The hard-gate test** (run every phase from 3): seed an unapproved business with contacts and facts;
  try enrich, report, verify, contacts_find, write, letter and send through every entry point (tool
  registry, graph, API, playbook runner). All refused, zero effects, zero cost events.

---

## 8. Offers, next best offer, capacity, allocation, autonomy

- **Offers** in `packages/config/src/offers.json` → `offers` table, Zod-validated (price, cost to
  serve, triggers, `fulfilment_ready`, daily cap). Only `web_build` is `fulfilment_ready` at start
  (it's the claim-this-site path); the others are `false` until you flip them (a new config version).
- **Next best offer** (`next_best_offer@1`, deterministic): per business, score each ready offer from
  its signals with weights in config (e.g. no website → web_build; competitors advertising while it
  doesn't → marketing; no video → video; unanswered reviews → reputation). One offer per contact
  window. CRM shows the scores, the pick and why.
- **Pull-based enrichment:** a daily job sizes the next 7 days from inbox capacity × approved
  allocations, and only those businesses go through contacts → verify → comply pre-check → report.
  A panel reports spend on businesses never contacted.
- **Origin split:** 40% icp / 30% signal / 30% local of approved send capacity; unused share rolls to
  the others. After 200 sends per origin, the bandit reallocates on margin per £ (ledger only,
  rule 12). Holdout unchanged.
- **Arms cap:** at most 6 live arms (origin × ICP/cell × offer), a compiler/allocator check.
- **Inboxes:** warm-up day, daily limit, provider, health. More than one inbox provider required by
  the capacity proposal (a check on the proposal, not on sends).
- **Autonomy:** S2 criteria per origin × offer (the existing lock: 50 real sends, edits ≤ 10%, zero
  breaches, per arm). Until met, Needs you shows **one batched card per campaign per day**, never one
  per lead. The first 50 real sends stay individually approved (D1).

---

## 9. Plan generator and approval

- `plan_generate@1` (deterministic, no model): ranks cells × offers × origins by
  `expected_margin = reachable × offer_fit_rate × P(paid) × first_year_value − acquisition_cost −
  cost_to_serve`, with P(paid) from the existing ranking prior (Beta(1,299), labelled assumed) until
  outcomes exist.
- Each proposed campaign shows: cells, offer, origin mix, channel (email; letter for UK sole
  traders / free-mail), allocation and share of each cell it burns, enrichment + send cost, inbox
  capacity needed and the domains/inboxes to buy and by when (warm-up 4–6 weeks, ≥ 2 providers),
  expected replies, sales and payback (ranges, assumptions labelled), and the stage gate: a 200-send
  test with pass/kill rules and a spend cap.
- One `outbound_plan` decision with campaign sub-cards; approve/edit/reject per campaign through
  `/api/decisions/:id/decide`. Safe default: reject (spends nothing, rule 19).
- A rejected cell × offer isn't proposed again for 30 days unless its data hash changes.
- Capacity purchases and scaling past stage 1 only for arms that passed their gate, each a new
  decision with results attached.

---

## 10. Cost estimates

Prices at 0.79 GBP/USD (`models.json`). Per-node estimates go in the node contracts; the 1.5× check
runs on fakes every phase.

| Node | Per run (estimate) | Basis |
|---|---|---|
| `map_cell` | £0.10–£0.45 per GM cell; cap £1.50 | 50–300 rows, ~60% with email × $0.0019 |
| `icp_research` | ~£0.25 per call, cap 5 calls → ≤ £1.25 per URL | ~25k in (pages) + ~8k out incl. thinking at $4/$20; Search grounding free under 5,000/month |
| `list_build` | ~£0.006 per ICP × city (batch) | 8k in / 2k out at $0.375/$1.875; grounding free under 5,000/month, then $14/1,000 |
| `resolve_entity` | £0 (adjudication £0.006 on ≤ 5%) | existing |
| `contacts_find` | £0.00 (CH directors) to £0.04 cap per business | treg routed people finder, `X-Treg-Route-Max-Cost` = cap |
| `verify_email` | £0.0063 per address | $0.008 PAYG [search] |
| `report` (offer uses rank: `marketing`, `reputation`) | £0.064 (cap £0.08) | ~10 treg calls, Local Falcon 9 points dominates |
| `report` (offer doesn't use rank: `web_build`, `video`, `sales_systems`) | ~£0.006–£0.02 (cap £0.03) | site + listing checks only; **no Local Falcon** (Archie, 2026-12-05) |
| `next_best_offer`, `plan_generate`, `allocation_gate` | £0 | deterministic |
| brief / write / verify / reply | existing estimates (v4 §3) | |

**Cost per sendable lead (UK, one 100-business sample, estimate):** mapping ~£0.15 + contacts ~£0.50 +
verify ~£0.63 + `web_build` reports (no rank) for ~35 passing ~£0.50 ≈ **£1.80 total, ~£0.05 per
sendable lead**, before writing (~£0.03). With rank reports (`marketing`/`reputation`) the reports are
~£2.25 and the total ≈ £3.50 (~£0.10 per lead). Gate A measures the real number.

**Per phase:** phases 1–7 run on fakes only: **£0 external spend**. Phase 8: ≤ £50 mapping + the
100-business sample (≈ £3.50, cap £10). Phase 9: 50 sends ≈ £1.50 model + Smartlead plan (monthly,
already planned) + NeverBounce credits.

---

## 11. Phases (fakes only until Phase 8)

**Protocol after every phase** (all must pass before the next; from your prompt): `pnpm check`;
the **full** suite with no skipped or deleted tests (any changed old test explained); a pass and a
fail test for every new rule; architecture tests (agents can't change guardrails; deterministic nodes
can't reach the model port); the hard-gate test (from Phase 3); migrations up and down on a fresh DB
and on the prod-copy rehearsal, placement test; end-to-end smoke on fakes (from Phase 4); node cost on
fakes ≤ 1.5× estimate and no paid call without `max_cost_gbp`; Playwright at 390 px (seeded, empty,
error; no sideways scroll; screenshots in `docs/screens/outbound-N/`) for cockpit phases; commit,
push, CI green, tag `outbound-phase-N`; report `docs/gates/outbound-phase-N.md` and one line in
`docs/progress.md`. Gate script: `pnpm gate:outbound --phase N`.

I continue automatically to the next phase after a pass, and stop only on: 3 failed fix attempts, a
conflict with CLAUDE.md or a rule, or Phase 8/9.

### Phase 1: Foundations

0. Merge the two branches (D1), resolve 12 conflicts, full suite green before any new code.
1. Migrations §5 (core 0040–0044, facts 0007, telemetry 0006) + contracts + placement.
2. I1 follow-ups re-tested for new tools (already built).
3. `integrations.json` + keys (`TREG_API_TOKEN`, `NEVERBOUNCE_API_KEY`, `GEMINI_API_KEY`) + fakes:
   `packages/ports/src/treg.ts` (REST client, `Idempotency-Key`, `X-Treg-Route-Max-Cost`, async job
   poller), `neverbounce.ts` (key never in a logged URL), `gemini.ts` (behind `ModelClient`, Batch
   adapter); recorded fixtures under `packages/ports/fixtures/{treg,neverbounce,gemini}/`. Smartlead
   fakes exist.
4. Sources: `treg_local_business`, `treg_people`, `neverbounce`, `gemini_grounding` in `sources.json`.
   Read MapsData's terms and CSV columns first-hand (needs `mapsdata.ai` allowlisted: D9).
5. CRM on `business_id` (`crm.ts`, `storage.crm.activity`, API, dashboard routes; `entity_id` still
   accepted as `gb-ch:` alias); stage `mapped`.
- **Files:** `packages/storage/migrations/**`, `packages/contracts/src/{outbound,offers,cells}.ts`,
  `packages/config/src/{integrations,keys,sources,offers}.json`, `packages/ports/src/*`,
  `packages/infra/src/crm.ts`, `apps/api/src/app.ts`, `apps/dashboard/src/**/crm*`.
- **Tests:** migration up/down; placement; config refuses a paid tool without `max_cost_gbp`; each new
  paid tool effect-recorded (crash after call → no second call, no second charge); NeverBounce key
  never in logs/effects/cost events (planted-key scrub); CRM shows a `us-fl:` business; old
  `/crm/:entity` routes still work.

### Phase 2: Market Map

1. `maps-categories.json`, `mapping.json`; `registry_count` importers (`scripts/import-cell-registry.ts`
   for CH bulk by SIC × LAD; `scripts/import-cbp.ts` for the CBP file, hash-pinned in the Census
   manifest).
2. `map_cell@1` node (contract, eval set, cost), mapper job (cron + queue), parser, resolution into
   businesses/external_ids/contacts/signals, cell aggregation, burn read model, monthly re-map +
   delta signals.
3. Map tab: heatmap of cells by expected margin with toggles (offer, signal, burn) and a cell sheet
   (registry vs treg, coverage, densities, offer fit, burn, cost).
- **Tests:** budget refuses the cell that would pass £50; cap passed as provider hold; parser drops
  review text/names/free-mail addresses; no people finder/NeverBounce/report/model call in a mapping
  run (compiler + runtime); re-map produces the expected delta signals on fixtures; heatmap numbers
  match a hand-computed fixture; 390 px screenshots.

### Phase 3: Plan generator + hard gate

1. `plan_generate@1`, `outbound_plan` decision with campaign cards; edit = new config version; reject
   → `cell_rejections`; capacity proposal card.
2. `allocation-gate.ts` in registry, compiler and send; `campaign_allocations` written only by the
   decide path; over-allocation → exception.
- **Tests:** the hard-gate test (§7); ranking reproduces a hand-computed fixture; a rejected cell isn't
  re-proposed within 30 days unless its data hash changes; safe default spends nothing; plan card at
  390 px.

### Phase 4: Three origins

1. `offer_research`, `icp_research@1`, TAM, campaign compiler extension, `list_build@1`, `candidate_icps`.
2. Local scrape lists from ICPs / hot sectors / standing list; cross-feeding; `business_origins`.
3. Dedupe order, quarantine, golden set +200 pairs; signal priority + 30-day swap.
- **Tests:** a planted instruction in a fetched page changes nothing (rule 4); evidence quotes must be
  in the page or the field is dropped; ≤ 5 Carbon calls per URL; same business found by three origins
  → one record with three origin rows; ambiguous → quarantine; resolve precision ≥ 0.99; E2E smoke
  URL → ICP → list → resolved businesses → cells.

### Phase 5: Send rules + offers

1. `uk@2`, `us@2` packs; routing to `sme_letter` or `held`.
2. `contacts_find@1` (CH directors → treg finder on own domain → listed business email), `verify_email@1`
   (valid-only; catch-all/unknown held and counted), `report@1` after verify + comply.
3. Offers catalog + `next_best_offer@1`; pull-based 7-day queue; origin split; bandit arms with origin;
   arms cap 6.
- **Tests:** pass + fail per new comply rule (named at Ltd ✓, named at sole trader ✗, free-mail ✗,
  unmatched ✗, US postal address ✗ on a follow-up…); `catchall` never sendable; report never runs before
  verify + comply; non-ready offer never sent; split rolls unused share; 7th arm refused; never-contacted
  spend reported.

### Phase 6: Send and reply

1. Smartlead: `origin`, `contact_id`, `offer_id`, `lia_ref` on every send; inboxes with provider and
   warm-up; capacity read from inboxes; breakers re-tested in the new flow.
2. Reply agent: classify ≤ 5 min (rules first, model only when no rule matches); answers from verified
   facts only; positive → booking link or checkout (existing offer links); reply sending on the ladder
   from D1 (D5); pricing exceptions to you; opt-outs suppress at once.
3. Customers: account view with lifetime value; cross-sell the next ready offer at most once per 60
   days on `existing_customer` basis.
- **Tests:** existing I3 suite unchanged and green; reply classified within the window on the fake
  clock; an answer citing no fact is blocked; opt-out → suppression + queued lead pulled; cross-sell
  refused at day 59, allowed at day 60.

### Phase 7: Cockpit completion + end to end

1. Missions = campaigns with the funnel and cost per step; tracks view (icp/signal/local: cost per
   sendable lead, reply rate, margin per £); CRM row fields (§10 of your prompt); batched Needs-you
   cards (held items, catch-alls, compliance blocks).
2. Command screen pieces from M1 that these need (headline, KPIs, needs-you inline).
3. **End-to-end on fakes:** URL → map → plan → approve → enrich → send (dry run) → reply → CRM, one
   seeded run, every number checked against a hand-computed fixture.
- **Tests:** E2E; holdout hidden everywhere (rule 22); only `/api/decisions/:id/decide` resolves cards;
  390 px screenshots of every new screen (seeded, empty, error).

### Phase 8: LIVE pilot (STOP before spending; STOP again with the Gate A report)

- Preflight card listing exact cells, caps and the £50 budget → you approve → mapping runs → you
  approve a 100-business sample → paid enrichment on it.
- Gate A report: cells mapped, cost, coverage vs registry, UK CH match rate, free-mail and sole-trader
  shares, offer-fit counts, overlap between origins in the same cells, and the per-origin funnel to
  "sendable" on one cell (e.g. plumbers, Manchester) with cost per sendable lead.

### Phase 9: LIVE sends (STOP before the first)

- Preflight: breakers live, Postmaster connected, real-model evals passed (existing hard precondition),
  inboxes warmed, legal details real. Then the first 50 sends, each approved by you.
- **Letters (Archie, 2026-12-07):** they stay off (`send-rules.json` `letters.allowed: false`) until both:
  1. the real legal details are in `infra.json` (`sender.legal`, postal address);
  2. one printed test letter has been opted out through its short URL (`/stop/<code>` adds
     `entity:<number>` to suppressions).

  Then letters are switched on **per campaign, on that campaign's approval card**, never globally. Build
  item for Phase 9: a "letters" option on the plan approval card that sets that campaign's
  `letters_allowed`. The global flag stays false.

---

## 12. Decisions for you (my recommendation first)

| # | Decision | Recommendation |
|---|---|---|
| D1 | Base branch | Merge the integrations and `prod-first-load` branches into this one at the start of Phase 1 |
| D2 | Google Maps data via treg/MapsData (overrides integrations decision 1 and the place-id-only rule for this source) | Yes, with §3.4: no review text/names, free-mail/unmatched addresses dropped, 365-day purge of unapproved rows, `paid_own_use` |
| D3 | Gemini as a second model provider behind `ModelClient` | Yes, for `icp_research` and `list_build` only; Claude stays for brief/write/verify/reply |
| D4 | Article 14 notice line + a static "how we got your details" page for named-person sends | Yes (you write the page text) |
| D5 | Reply sending on the autonomy ladder from D1 | Yes; classification automatic |
| D6 | Which offers are `fulfilment_ready` at start | `web_build` only |
| D7 | US pilot metro | Tampa Bay (Hillsborough + Pinellas), in Florida |
| D8 | Census CBP file | You download the county CBP file (I'll give the exact URL in Phase 2), or allowlist `www2.census.gov` for the build |
| D9 | Allowlist `mapsdata.ai` (docs + terms only) | Yes, so Phase 1 reads the CSV columns and retention terms first-hand |

## 12a. Decisions (Archie, 2026-12-05)

- **D1–D5, D7, D9:** yes as recommended. D1: the merge is its own commit (tag `outbound-phase-0`)
  and passed the full protocol before new code. D4: I draft the "how we got your details" page
  (identity, purpose, legitimate interests, data source, categories, retention, rights incl.
  objection/opt-out) for Archie to edit and approve before Phase 9.
- **D6:** `web_build` only is `fulfilment_ready`, but offer-fit scores are computed for **all**
  offers so the plan card shows demand for each.
- **D7:** Tampa Bay = Hillsborough + Pinellas.
- **D8:** allowlist `www2.census.gov` once, commit the county CBP file as a versioned fixture (URL +
  date), then remove the host.
- **Change:** the report step runs Local Falcon Maps rank only when the chosen offer `uses_rank`
  (`marketing`, `reputation`); `web_build` reports skip it (§10 updated).

**Found in Phase 1 (first-hand reads):**
- MapsData's CSV has **no place id column** (17 columns). Rows are anchored by name + postcode/address
  + domain; `external_ids(places_id)` stays empty for this source. City scrapes can leak rows from
  outside the city, so Phase 2 re-places each row by its postcode / ZIP.
- treg path parameters are sent as query parameters (assumption; confirmed on the first live call in
  Phase 8). NeverBounce's error status names and price are assumed until Phase 9.
- Every paid integration tool (Exa included) is now effect-recorded with a `max_cost_gbp`.
- Git tags can't be pushed from cloud sessions (the proxy refuses them): tags `outbound-phase-N` are
  local only and named in each gate report with their commit.

## 13. What you need to set up before Phase 8

1. **treg:** account, team, a prepaid balance (≥ $70 covers the £50 map + sample), an agent API key →
   Controls → Keys `TREG_API_TOKEN`.
2. **NeverBounce:** account, a Custom Integration app, API key → `NEVERBOUNCE_API_KEY`; ~1,000 credits.
3. **Gemini:** a paid-tier API key → `GEMINI_API_KEY` (Carbon has no free tier).
4. **Smartlead:** Pro plan or higher (webhooks), inboxes added, webhook with signing, Bypass hostname
   (as in the v4 Phase 3 report).
5. **Sending domains and inboxes:** bought now, across **two inbox providers**, warm-up started
   (4–6 weeks). UK and (if US goes ahead) US domains; a US postal address for CAN-SPAM.
6. **LIA:** a written legitimate-interests assessment for named-person B2B email; its reference goes in
   config (`lia_ref`).
7. **Real sender and legal details** in `packages/config/src/infra.json` (company number, registered
   office, postal address); placeholders block real sends today.
8. **US metro choice** (D7).

## 14. Backlog (after Gate A; nothing here is built before it)

Archie, 2026-12-12: no more changes before Gate A. These wait until Gate A has been reported and approved.

1. **An approval step for a new mapping plan (replaces the Phase 8 settings).** After End Phase 8, the
   current mapping config (its `phase8` block) maps nothing more, even with `market_map` switched back on
   (decision of 2026-12-09). The next mapping run needs its own plan: cells, budget, per-cell cap,
   preflight checks and spend tier. It goes to Archie as one Needs-you decision, through the one
   recorded-approval path (rule 18). Once approved, it replaces the `phase8` block. Nothing maps until
   then.
