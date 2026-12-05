---
type: build-report
date: 2026-11-30
status: approved 2026-11-30 (D1–D5, agent_actions, colour cues). Moved onto the merged v4 tip; M0 in build
branch: claude/exciting-galileo-s00ypd (from claude/nifty-curie-91l1nq @ 2463a7f, v4 Phases 1–2 merged as PR #3)
phases: M0 Foundations, M1 Command, M2 Mission page (one gate each)
---

# Agent Engine OS: the dashboard rebuilt around missions

**What changes for you.** You open one screen on your iPhone and see your missions working: which agents
are acting right now and why, what each mission has earned against its bet, and the two or three things
that need you, with the buttons inline. Every dot is a real company and every colour is a sector or a
state. Nothing on screen is decoration.

**What this document is.** How missions map onto tables that already exist, the endpoints, where every
old panel goes (nothing is orphaned), the components, the migrations, and three phases with gates. No
code has been written.

---

## 0. Read this first: a collision with the v4 branch

> **Resolved 2026-11-30.** v4 Phases 1–2 were approved and merged into the default branch (PR #3,
> `2463a7f`). This plan now sits on that tip: missions read v4 `opportunities` (D1) plus today's
> `experiments` (D3), and its migrations are numbered after v4's (§8). The rest of this section is
> kept as the record of why.

I checked every remote branch against the default branch tip (`claude/nifty-curie-91l1nq` @ `0543c66`).

| Branch | State | Collides? |
|---|---|---|
| `claude/cockpit-ui-plan` | merged (PR #2), nothing ahead | No |
| `claude/engine-custom-domain` | nothing ahead, 39 behind | No (stale; safe to delete) |
| **`claude/fervent-mayer-5wa5jl`** | **8 commits ahead, not merged.** v4 Phases 1–2 (vault schema, source registry, guardrail layer). Its build report says it's waiting at the Phase 2 gate for you | **Yes, in four places** |

**The four collisions with v4 (`fervent-mayer`):**

1. **A v4 "opportunity" is already a mission.** v4 renames today's `opportunities` table to
   `lead_scores` (migration core `0031`) and creates a new `opportunities` table (core `0032`): one
   approved bet = Problem × Segment × Route × Channel, with `status` (proposed → approved → running →
   paused/scaled/killed), `spend_gbp`, `revenue_gbp`, `approval_id`, and `opportunity_stages` with a
   spending cap per stage. That is exactly "one approved bet worked by several agents, with a budget". If
   I build a separate `missions` table on today's default branch, we get two tables for the same idea.
2. **Migration numbers.** v4 uses core `0031`–`0034`, facts `0004`–`0005`, telemetry `0004`. Anything
   I add on the default branch would take the same numbers and clash on merge.
3. **Businesses.** v4 adds a `businesses` table (facts) with `market`, `region` (a UK nation, not a
   borough) and `industry_code` (one of 17 SIC divisions, much coarser than Dental or Plumbing). Sector
   and place must sit alongside it without contradicting it.
4. **Cockpit changes.** v4 `PLAN.md` §7 adds panels to the *old* pages (`portfolio_pnl` on Home,
   `ProblemMap` on Board, a `PnlTable` on Analytics, opportunity cards on Ideas). This plan replaces
   those pages, so §7's panels need homes in the new shell (listed in §5 below).

**My recommendation (decision D1):** approve or reject v4 Phases 1–2 first and merge them. Then I build M0
from the merged tip, and **a mission is a v4 opportunity** that is approved, running, paused or scaled.
No `missions` table. If you'd rather keep v4 parked, the fallback is in §2.4: same screens, reading
today's `experiments` only, with a short migration list that I'd renumber when v4 lands. That costs a
rebase and some rework, so I don't recommend it.

---

## 1. Decisions (approved by Archie, 2026-11-30)

All five approved as recommended, with these additions:

- **D1:** missions = v4 opportunities with status approved, running, paused or scaled. No `missions`
  table.
- **D2:** the 5-digit codes in §3, all confirmed on the Companies House condensed list (see §3).
  Cafes is 56102 only (56101 licensed restaurants and 56103 take-aways stay out).
- **D3:** targets are labelled "assumed" until they're set in a signed config.
- **`agent_actions` approved.** The "why" is 2–3 short structured reasons the node writes at step end,
  each length-capped (config `reason_max_chars`, test). It's never raw model reasoning.
- **Colour cues approved:** halo for live, word tag for needs-you, ring for customers, with the test.
- **Order:** the date-dependent tests were fixed first, on the default branch (`ae93940`). M0 starts
  only after v4 Phases 1–2 merge, after this plan is rebased onto that tip.

The original table:

| # | Decision | Recommendation | Why |
|---|---|---|---|
| D1 | Order of work vs v4 | Merge v4 Phases 1–2 first; build missions on v4 `opportunities` | One concept, one table, no migration clash (§0) |
| D2 | Where the six sectors come from | **Extend `sic-sectors.json`** with a `mission_sectors` block keyed by **5-digit** SIC codes | Today's file works at 2-digit *division* level: it can't tell Dental (86230) from GPs (86210), or Plumbing (43220) from Electrical (43210). Same file, as you asked, but at a finer grain |
| D3 | Missions before v4 Phase 4 exists | Missions read from v4 `opportunities` **and** today's `experiments` (approved idea cards with a budget) through one adapter | v4 doesn't compile opportunity #1 (GM SME websites) until its Phase 4. Without the adapter the Missions screens would be empty until then |
| D4 | v4 §7 cockpit panels | Built into this shell (homes in §5), not onto the old pages | Avoids building pages we're about to retire |
| D5 | Old pages with no new home yet (Vault, Inbox lists, Controls, Keys, Budgets, CRM list, Board) | Kept, unchanged, under **Engine sheet → More** until Map/Agents phases replace them | "No orphans" without building Map/Agents early |

---

## 2. Missions on existing tables

### 2.1 Verdict: no `missions` table (if D1 is approved)

A mission is a **read model** (`packages/infra/src/missions.ts`), not a table and not a SQL view.
A SQL view won't work because the data sits in three places that can't be joined in SQL: the core D1
database, the facts D1 database (companies) and the per-run `RunState` Durable Objects (node runs).
`placement.ts` forbids cross-database queries, and that stays true. The read model queries each store
separately and joins in TypeScript. All maths happens in code (CLAUDE.md rule 4), with tests.

### 2.2 Field-by-field mapping (v4 merged)

| Mission field | Comes from | Notes |
|---|---|---|
| id | `opportunities.opportunity_id` (latest `version`) | |
| title (the challenge in plain words) | opportunity `config.mission.title` | **Contract change:** a `MissionBlock` Zod schema (title, bet, targets, optional `sic_codes`, `lad_codes`) in `packages/contracts`, read from `config.mission`. v4's opportunity `config` is untyped JSON until its Phase 4 config spec; that spec takes this block in, and you sign it with the rest of the config. No new column. A missing or invalid block means the mission shows "Untitled bet" and **assumed** targets |
| challenge text | `problems.statement` via `opportunities.problem_id` | |
| bet text | `config.mission.bet` | |
| targets | `config.mission.targets` = `{ reply_rate: 0.04, reply_to_customer: 1/3, max_cost_per_reply_gbp: 25 }` | Zod-validated; scorecards compare against these. Until set in a signed config they come from `packages/config/src/missions.json` defaults and are **labelled assumed** (D3, rule 23) |
| sector | `config.mission.sic_codes`, else `segments.filters.sic_codes` → `mission_sectors` (D2) | One sector per mission; a mission spanning two sectors shows "Mixed" in grey; none → "other" |
| place | `config.mission.lad_codes`, else `segments.filters.lad_codes` → `places.json` name (one borough, "Greater Manchester" if all ten, else the county); else `segments.region` (a UK nation) | |
| status | `opportunities.status` + live state | Tag: **earning** (paid revenue in 30 days), **needs-you** (an open decision on it), **live** (an agent acting now), else running/paused |
| budget | sum of `opportunity_stages.cap_gbp` for the current approval | |
| spend so far | `cost_events` where `opportunity_id` = mission (non-synthetic, `dry_run` shown as simulated spend) | **Not cached** (it feeds caps) |
| day N | days since `opportunity_stages.entered_at` of the first stage after approval | |
| steps | the compiled graph's nodes grouped into six steps by `mission-steps.json` (config) | See 2.3 |
| per-step count, cost, agent | counts from the tables in 2.3; cost = `cost_events` by `node_id` → step; agent = the node's role | |
| current step | the step holding the newest open node run (`agent_actions`, 2.5) | |
| live action + reasoning | latest `agent_actions` row for the mission | |
| result so far | `revenue_events` (real), else expected value **labelled estimated** | |
| decisions | `decisions` where `source_ref` or `context.opportunity_id` = mission | Resolved only through `/api/decisions/:id/decide` |

### 2.3 The six steps

`packages/config/src/mission-steps.json` maps graph node kinds and playbook steps to steps. It's config,
so changing it needs no code change.

| Step | Node kinds / playbook steps | Count = | Agent (role → display name) |
|---|---|---|---|
| Find | `resolve_entity`, `detect_signal`, universe build | companies in the segment matching the signal (`lead_scores` / `universe_members`) | researcher → **Scout** |
| Read | `enrich`, `brief`, `research` | companies with a brief / website facts | researcher → **Reader** |
| Demo | demo page build | `demo_pages` rows | writer → **Designer** |
| Contact | `write_message`, `check`, `comply`, `send` | split: **Email** (`outbox` / v4 `touches` channel email) and **Letter** (`letters`) | writer + checker + operator → **Writer**, **Checker**, **Sender** |
| Reply | `handle_reply`, `post_reply` | `mail_messages` inbound / v4 `replies` | writer → **Replier** |
| Close | claim / checkout | `site_claims` → `revenue_events` → `customers` | **You** (dashed card, L0/L1: always yours) |

Connector labels ("52 had a site worth fixing") are worked out by `mission-steps.json` templates
filled with counts in code. A model never writes them.

### 2.4 Before v4 Phase 4 (D3), and the fallback if v4 stays parked

`MissionSource` is one interface with two adapters:

- `v4OpportunitySource`: the mapping in 2.2.
- `experimentSource`: today's `experiments` (status running, `budget_gbp`, `spent_gbp`, `approval_id`,
  `instance_id` → `workflow_instances`), with title/challenge/bet from the linked `idea_cards.card` and
  `hypotheses`, and targets from an optional `mission` block on the idea card (the same `MissionBlock`
  schema; defaults from `missions.json`, **labelled assumed**, rule 23). Sector and place come from that
  block's `sic_codes`/`lad_codes`. Today's `market_key` is a board market (e.g. `smes`), not a sector or
  a place, so an experiment without a block shows sector "other" and "Place not set".

When v4 Phase 4 compiles opportunity #1, its experiment (if any) is linked by `hypothesis_id` and shows
once, as the opportunity.

### 2.5 The one new table: `agent_actions` (telemetry)

**Why the existing tables can't do it:** the "Now" ticker, live pulses, "Right now" and "Why it's
replying this way" need one ordered stream of what each agent just did, on which company, for which
mission, with its reasons. Today:

- node runs (`graph_node_runs`) live inside each run's own Durable Object, so listing across runs means
  opening every one;
- `run_log` is free-text step logging with no mission, company or reasons;
- `workflow_events` is local-only.

None of them can be read as one feed cheaply.

`agent_actions` (telemetry D1, append-only):

```
action_id TEXT PK, at TEXT, run_id TEXT, graph_id TEXT, node_id TEXT, task_id TEXT,
mission_id TEXT,            -- opportunity_id or experiment id
mission_kind TEXT CHECK (mission_kind IN ('opportunity','experiment')),
entity_id TEXT,             -- the company (plain id; no cross-DB foreign key)
step TEXT CHECK (step IN ('find','read','demo','contact_email','contact_letter','reply','close')),
agent TEXT,                 -- display name from config
phase TEXT CHECK (phase IN ('start','end','fail')),
action TEXT,                -- template-rendered from structured fields, never raw fetched text (rule 4)
reasons TEXT,               -- JSON array of 2–3 short structured reasons the node writes at step end;
                            -- each length-capped; never raw model reasoning
quote_ref TEXT,             -- pointer to the inbound message being answered (shown via the existing inbox read path)
cost_gbp REAL, synthetic INTEGER NOT NULL DEFAULT 0, dry_run INTEGER NOT NULL
```

**The "why" (approved):** 2–3 short, structured reasons that the node itself writes when the step
ends: `{ code, text }`. `code` comes from a fixed list per node kind in `mission-steps.json`; `text` is
capped at `reason_max_chars` (config, default 90). A start row carries none. They are never the
model's raw reasoning. The writer rejects more than 3 reasons, over-length text, unknown codes and
anything that fails the secret scrub (tests for each).

It's written by the graph interpreter and the playbook runner at node start and end, in the same place
they already write `graph_node_runs` and `cost_events`. Rules that apply:

- Rule 4 (untrusted content): `action` and `reasons` are built from structured node outputs. Quoted
  inbound text is fetched by reference through the existing inbox path and shown as a quote, never fed
  back to an agent.
- Rule 20 (secrets): it passes the same secret scrub as `toPanelResult`.
- Retention: 30 days, rolled into `daily_rollups`.

"Acting now" means a `start` with no matching `end` or `fail`, younger than `live_window_seconds` (config,
default 120). That one rule drives the live pill count, the pulses and the ticker.

---

## 3. Sector and place on every company

> **Superseded 2026-12-01:** sector and place now live on v4 `businesses` (every country), with versioned SIC 2007 / NAICS 2022 codes and UK or US places. See `brain/build-reports/os-country-aware-plan.md` and `docs/gates/os-m0b.md`.

- **Facts migration** adds `sector`, `place`, `place_kind` (`borough` | `county`), `sector_map_version`
  and `place_source` to `entities`, plus an index on `(sector, place)`. `entities` stays the one place
  they're stored: v4 `businesses` rows are derived from `entities` by id (`gb-ch:<number>`), so they're
  read through that id rather than copied (two copies could drift).
- **Sector:** first matching 5-digit SIC code in `sic-sectors.json → mission_sectors` (D2).
  - The map you approved, **all confirmed on the Companies House condensed list**:

    | Sector | Codes (CH description) |
    |---|---|
    | Dental | 86230 Dental practice activities |
    | Joinery | 16230 Manufacture of other builders' carpentry and joinery; 43320 Joinery installation |
    | Plumbing | 43220 Plumbing, heat and air-conditioning installation |
    | Electrical | 43210 Electrical installation |
    | Cafes | 56102 Unlicenced restaurants and cafes (56101 and 56103 stay out) |
    | Accountants | 69201 Accounting and auditing activities; 69202 Bookkeeping activities; 69203 Tax consultancy |

  - The list itself is checked in as `packages/config/src/ch-sic-codes.json` (731 codes, imported from
    `https://resources.companieshouse.gov.uk/sic/` by `pnpm sources:sic`). A config test fails if any
    `mission_sectors` code isn't on it.
  - Known bias: CH puts unlicensed restaurants and cafes under one code, so the Cafes wedge includes
    unlicensed restaurants (logged in `docs/known-biases.md`).
  - Anything else is `other` (grey). Each sector keeps its ink for good: stored in `tokens.json` by
    sector key, never by position.
- **Place:** from the `lad_code` already resolved from the registered postcode at ingest.
  - The 10 GM boroughs are already named in `universe.lead_gen.json`.
  - Outside GM: LAD → county from the ONS LAD-to-county lookup (open data, downloaded by hand like the
    ONS postcode file), compiled into `packages/config/src/places.json`.
  - No postcode or no LAD: `place = null`, shown as "Place unknown" and counted. It's never guessed.
- **Set at ingest from now on** (step 1 of the universe ingest writes it).
- **Backfill:** `pnpm backfill:sector-place`, a Node script that is idempotent and resumable in batches
  of 500, with a `--dry` count mode. On Cloudflare it runs as part of `rehearse:prod` (v4 condition 2)
  before deploy. Gate evidence: 100% of entities have a non-null sector (including `other`), and the
  share with a place is reported.

---

## 4. Endpoints

### New

| Endpoint | What | Cache |
|---|---|---|
| `GET /api/panels/command_headline` | The finding headline, built from data by a template in code (e.g. "Four missions are live across Greater Manchester. Dental is paying best."). Says "Too early to call a best sector" below a minimum spend (config) | no |
| `GET /api/panels/command_kpis` | Earned 30 days ± vs previous 30; back per £1 spent ± ; runway days | no (spend) |
| `GET /api/panels/missions_in_flight` | One row per live mission: sector, status tag, title, 6-step track, Now line, spend/budget, result | no (spend) |
| `GET /api/panels/territory` | Sector × stage dots (company ids, stage, replied/customer flags), live pulses, wedge totals, return per £1 per sector (estimated label) | dots 60 s; pulses come from the live stream |
| `GET /api/panels/sector_readout?sector=` | Readout card for one sector | no (spend) |
| `GET /api/panels/agents_at_work` | Per agent: initials, name, output and spend today, current task, spend vs cap | no (caps) |
| `GET /api/missions` | List: live, proposed (idea cards and opportunities awaiting approval), finished | no |
| `GET /api/missions/:id` | Header, challenge, bet, targets, day N | no |
| `GET /api/panels/mission_scorecard?id=` | 2×2 against the bet | no |
| `GET /api/panels/mission_flow?id=` | Step cards, connectors with drop-off, Email/Letter split, current step | no |
| `GET /api/panels/mission_now?id=` | Acting agent, quoted message (by ref), 2–3 reasons, the draft's decision id for Edit/Send | no |
| `GET /api/panels/mission_firms?id=` | Stacked bar counts + top firms with stage tag | 60 s |
| `GET /api/live` | **Server-sent events**: new `agent_actions` rows (start/end/fail), live-agent count. Polls telemetry every 3 s server-side, closes after ~55 s with `retry:`, and the browser reconnects with `Last-Event-ID` | never |
| `GET /api/live/recent?after=` | The same events as JSON. The 30-second polling fallback when SSE fails | never |

All panels go through the existing `toPanelResult` guard: holdout fields stripped (rule 22), synthetic
rows dropped unless the setting is on (rule 10), secrets refused (rule 20). "Not cached" means
`cacheable: false` in the panel registry. **No KV or Cache API on anything that feeds spend caps.**
Hono's SSE helper and Workers' streaming limits get checked against current docs before M0 code (rule 2).

### Existing, reused unchanged

- `POST /api/decisions/:id/decide`: **the only way any card resolves**, including Edit/Send, which
  already takes `edited_text`.
- `GET /api/decisions`, `POST /api/decisions/request` (the "Go live" request and the "start a mission"
  empty-state actions raise decisions here).
- `GET /api/controls`, `POST /api/controls/queue` (pause queue), `POST /api/controls/kill` (stop
  everything).
- `GET /api/panels/needs_you` (gains an optional `mission=` filter).
- `GET /api/crm/:id` (company page).
- `/api/ideas*` and `/api/plans/:graph`.
- `GET /api/inbox`, `/api/vault*`, `/api/keys`, `/api/budgets`, `/api/health`, `/api/runtime`.

### Engine sheet controls (behind a confirm sheet)

- **Pause queue:** existing endpoint.
- **Stop everything:** existing global kill.
- **Go live / dry run:**
  - "Dry run" sets the global kill on immediately.
  - "Go live" never flips anything directly. It raises a `go_live` decision with money at stake and a
    safe default of "stay in dry run". Rule 9 still holds: on any build where dry-run is enforced, the
    sheet says so and the decision can't be approved.

### Superseded (kept until M2's gate, then removed with their tests)

`GET /api/home`, `GET /api/overview`, `GET /api/today`. Each one's data feeds an M1 panel.

---

## 5. Old panel → new home (no orphans)

"More" = the list under Engine sheet → More. Those pages keep working unchanged inside the new shell and
theme until a later phase rebuilds them.

| Old (page / panel / tab) | New home | Phase |
|---|---|---|
| Home › `brief` | Command finding headline | M1 |
| Home › `kpis` (primary) | Command KPI strip (earned 30 d, back per £1) | M1 |
| Home › `kpis` (secondary) | Missions list header (totals) | M2 |
| Home › `runway` | Command KPI strip, runway days (needs-you colour under 14) | M1 |
| Home › `needs_you` | Command "Needs you" (inline actions) | M1 |
| Home › `money_by_day`, `money_by_playbook` | Missions list header: 30-day earned vs spent chart (Recharts) | M2 |
| Home › `live_runs` | Now ticker + Agents at work + mission "Right now" | M1/M2 |
| Home › `pipeline` | Territory radar rings + mission firms bar | M1/M2 |
| Home › `playbook_board` | Agents at work (spend vs cap); autonomy level → More › Controls | M1 |
| Home › `spend_split` | Sector readout "spent"; Agents at work spend | M1 |
| Home › `health` | Engine pill turns broken-red + Engine sheet health list | M0 |
| Home › tab "Needs you (all)" | `/needs-you` full list, reached from Command "See all" | M1 |
| Home › tab "Quality" | More › Data quality | M0 |
| Ideas (feed, pass/fail), `/ideas/:card` | Missions › "Proposed": approving one makes it a mission | M2 |
| `/plans/:graph` | Mission page step flow; raw plan view stays at `/plans/:graph` (linked) | M2 |
| Board › `board_heatmap` | Map tab (later phase); until then More › Board, linked from the Map placeholder | M0 |
| CRM list, Facts, Verify | Map tab (later); until then More › Companies | M0 |
| CRM company `/crm/:id` | Company page (tap target from radar, firms, decisions) | M0 (theme) |
| Inbox › Awaiting approval | Command Needs you + mission "Right now" | M1/M2 |
| Inbox › Sent, Replies, Agent drafts, Letters | Mission page firms list; full lists at More › Inbox | M2 |
| Vault (notes, ideas matrix, import) | More › Vault | M0 |
| Controls (playbooks, autonomy, alerts, outbox) | Engine sheet (kill, queue, mode) + More › Controls | M0 |
| Controls › Keys, Budgets, Health | More › Keys / Budgets / Health | M0 |
| `/kit` (hidden kit page) | Kept hidden; gains the new components | M0 |
| v4 §7 `portfolio_pnl` | Command KPI strip (runway, margin) + Missions list header | M1/M2 |
| v4 §7 `breakers` strip | Engine pill state + Needs you (one exception card each) | M1 |
| v4 §7 `ProblemMap` | Map tab (later phase) | later |
| v4 §7 `PnlTable` | Missions list (per mission) | M2 |
| v4 §7 Ideas card fields | Missions › Proposed cards | M2 |

**Redirects** (in `redirectOf`, each with a test):

- `/` → Command.
- `/ideas` → `/missions?tab=proposed` (at M2).
- `/board` and `/crm` → `/more/…` (M0).
- `/controls` → Engine sheet open (M0).
- Every v2 redirect that exists today keeps working, re-pointed where its target moved.

A test walks every old route and asserts it lands on a page that renders (no 404, no blank).

---

## 6. Design system

- **`packages/config/src/tokens.json`** holds every value you listed: base, status, sector inks by key,
  type scale, radii, touch target, motion durations. It's validated by Zod.
- **A build step** (`scripts/gen-tokens.ts`, run by `pnpm dev`, `pnpm build` and a freshness test)
  writes:
  - `apps/dashboard/src/theme/tokens.css`: `:root` CSS variables;
  - `apps/dashboard/src/theme/tokens.ts`: a typed object for d3/Recharts.

  Charts and CSS read the same values.
- **Contrast test**: computed in code, as part of `pnpm check`.
  - `muted` passes 4.5:1 on ink, panel and raised (6.53 / 5.90 / 5.24).
  - `text` and every status and sector ink pass 4.5:1 on ink and panel.
  - `faint` is 4.19 on raised, so the test allows it on axes and gridlines only (3:1 for graphics),
    never on text.
- **Colour clashes (cues approved):**
  - Joinery #E69F00 sits close to live #FF6B35.
  - Cafes #F0E442 sits close to needs-you #FFC857.
  - Plumbing #2BB58F also sits near earning #6FD8B5.

  The rule "status colours are never reused" holds, but meaning must not rest on hue alone:
  - live = orange **plus** a halo and pulse;
  - needs-you = yellow **plus** a tag with words;
  - customer = green **plus** a ring.

  A test asserts each status mark carries its non-colour cue (`StatusMark` renders the halo, word tag
  or ring from the status alone, so no caller can draw the colour without its cue).
- **Fonts**: Bricolage Grotesque (headlines and hero figures) and Instrument Sans (UI) are self-hosted
  through their `@fontsource` packages, so there are no external font calls behind Access.
  `font-variant-numeric: tabular-nums` applies to every figure. Exact package names get checked at
  build time.
- **Type scale** 29/22/19/16/14/13/12/11 px. A lint test fails any CSS `font-size` under 11 px.
- **Shape**: radius 18 panels / 14 tiles / 6 chips; cards have no borders and use 1 px `line`
  dividers. A test checks every `button`/`a` in the new screens is at least 44×44 px at 390 px.
- **Dark only.** The tokens are a dark palette, so the light theme is retired for the new shell. The
  iOS status bar is `black-translucent`.
- **Motion** only for real events:
  - the live pulse on acting agents and companies;
  - one slow radar sweep;
  - the Now ticker.

  All three are off under `prefers-reduced-motion` (CSS and a `useReducedMotion` hook for SVG). The
  ticker then shows the latest action statically.
- **Headlines are findings.** `headline(…)` functions in code turn numbers into sentences with
  tests (e.g. no "best" claim on fewer than N paid outcomes; "estimated" appended when revenue isn't
  real).

---

## 7. Components (`apps/dashboard/src/os/`)

- **Theme and primitives:**
  - `tokens.ts`/`tokens.css`;
  - `Card`, `Tile`, `Chip`, `SectorChip`, `StatusTag`, `Bar` (value vs limit, needs-you over 90%);
  - `TargetBar` (bar with target tick), `Kpi` (hero figure + change);
  - `Finding` (headline), `EstimatedLabel`, `SimulatedLabel`, `LivePulse`;
  - `EmptyState` (always an action button with its estimated cost), `ErrorState` (one panel failed;
    retry), `Skeleton`.
- **Shell:**
  - `AppShell`, `TopBar`, `EnginePill` ("Live, 6 agents working" / "Dry run" / "Paused" / "Stopped" /
    "Broken");
  - `EngineSheet` (mode, pause, stop, health, More list, show-simulated toggle);
  - `ConfirmSheet`, `BottomBar` (Command, Missions, Map, Agents), `Placeholder` (Map/Agents: says what's
    coming and links to the interim page).
- **Live:** `useLive` (SSE with 30-second polling fallback, backoff, `Last-Event-ID`), `NowTicker`,
  `useReducedMotion`.
- **Command:**
  - `CommandHeader`, `KpiStrip`;
  - `MissionCard` with `StepTrack` (6 nodes: done in sector ink, current live orange with halo,
    pending outlined, names under);
  - `TerritoryRadar` (SVG, d3-scale + d3-shape: 6 wedges × 5 rings found → researched → contacted →
    replied → customer, outward from the centre; one dot per company, deterministic placement by
    company id hash so dots don't jump; replied = white; customer = earning green + ring; pulses from
    `useLive`; sweep; total in centre; wedge labels with return per £1);
  - `SectorChips` (the accessible control, `aria-pressed`), `SectorReadout`;
  - `InlineDecision` (two actions; shows "Done. <outcome>" in place), `AgentRow`.
- **Mission:**
  - `MissionHeader` ("Day N" pill, sector/place chip, status, title), `ChallengeBet`;
  - `Scorecard` (2×2), `StepFlow` with `StepCard`, `Connector` (drop-off label), `ContactSplit`
    (Email | Letter), `CloseCard` (dashed, "You");
  - `RightNow` (agent, quoted message, `ReasonList`, Edit/Send → decide);
  - `FirmsBar` (stacked: skipped, read, contacted, replied, customer), `FirmRow` (stage tag),
    `MissionDecision`.
- **Reused from the kit:** `DecisionCard` logic (wrapped by `InlineDecision`), `SegmentedBar` (base of
  `FirmsBar`), `usePanel`, panel registry, layout JSON.

**Radar density.** A dot is drawn for each company in the six sectors. Above 4,000 dots (config), the
outer "found" ring switches to a density band with its count written on it. It never samples silently.

**Layouts**: new `packages/config/src/layouts/command.json` and `mission.json`, validated by the existing
layout checker. **Dependencies added**: `d3-scale`, `d3-shape` (+ types), the two `@fontsource`
packages. Recharts stays for plain charts. React 19 + Vite unchanged.

---

## 8. Migrations

Numbered after v4's (core `0031`–`0034`, facts `0004`–`0005` and telemetry `0004` are taken). Rule
for parallel work: whichever branch merges second renumbers its migrations first.

| File | Database | Change |
|---|---|---|
| `facts/0006_sector_place.sql` | facts | `ALTER TABLE entities ADD sector, place, place_kind, sector_map_version, place_source` (+ `businesses` same columns); index `(sector, place)` |
| `telemetry/0005_agent_actions.sql` | telemetry | `agent_actions` + indexes `(at)`, `(mission_id, at)`, `(entity_id, at)` |
| (none) | core | **No core migration.** Mission title, bet and targets live in the signed opportunity config (Zod contract change + tests); `experiments` get them through the idea card contract |

Each has a down file in `migrations-down/`, a placement entry, and a placement test. Each is rehearsed
on a copy of production by `rehearse:prod` before any deploy. Contract, tests and migration go in one
commit (CLAUDE.md §3).

---

## 9. Phases and gates

`pnpm gate:os --phase M0|M1|M2` writes `docs/gates/os-mN.md`. **I stop for your approval at each.**
Everything stays dry-run; Stripe stays in test mode.

**Every gate checks:**

- `pnpm check` green;
- the approvals test (below) passes;
- Playwright at 390×844 against three data sets: **seeded** (screens DB), **empty**, and
  **simulated-off** (synthetic rows exist but the setting is off, so none may appear);
- a **forced-failure** test: `AE_FAIL_PANEL=<name>` makes one panel query throw; that panel shows
  `ErrorState`, every other panel still renders;
- a **reduced-motion** test: with `reducedMotion: 'reduce'`, `document.getAnimations()` is empty and
  the sweep and pulse elements are static;
- before/after screenshots in `docs/screens/os-*` (390 px, plus 1440 px for reference);
- every empty state has an action button showing its estimated cost (test walks the empty data set);
- entries in `docs/decisions.md` (and `docs/known-biases.md` where relevant, e.g. registered-office
  place).

**The approvals test** (`tests/os-approvals.test.ts`, extending `tests/cockpit-static.test.ts`):

- no file under `apps/dashboard/src/os/` sends a request that resolves a decision except
  `POST /api/decisions/:id/decide`;
- clicking each inline action in the browser records an `owner_approvals` row (or "defaulted", rule 19)
  and nothing else;
- the Go-live control can't change mode without an approved decision.

### M0 Foundations

1. `tokens.json` + generator + contrast/size/touch tests; fonts; dark theme.
2. App shell: top bar, engine pill + sheet (mode, pause, stop behind confirm, health, More list,
   simulated toggle), bottom bar, Map/Agents placeholders, `/` still shows the old Home inside the new
   shell until M1.
3. Web app manifest (`display: standalone`, `theme_color` ink, name "Agent Engine"), icons (180 Apple
   touch, 192, 512, maskable), `apple-mobile-web-app-*` meta. They're served from Workers static assets
   behind Access. Access must allow the manifest fetch for the home-screen icon to work: checked against
   current Access docs, and if it can't, the gate report says so.
4. Old routes redirected (§5) with the route-walk test.
5. Sector/place migration, ingest change, backfill script, `mission_sectors` and `places.json` config,
   tests.
6. Mission data model: `MissionSource` + both adapters, `mission-steps.json`, contract changes, unit
   tests on fixed fixtures (hand-computed step counts, spend, day N, status tag).
7. `agent_actions` migration + writers in interpreter/runner + `/api/live` (SSE) + `/api/live/recent`
   + `useLive` with fallback test (SSE blocked → polling still delivers within 30 s).
- **Gate extras:** 100% of entities have a sector after backfill (place coverage reported); live
  events arrive in the browser in the seeded run; every old route renders.

### M1 Command

1. The seven Command panels (§4), `command.json` layout, headline templates with tests.
2. Territory radar + sector chips + readout; keyboard and screen-reader path through the chips.
3. Inline decisions with "Done. <outcome>" in place.
4. Agents at work.
- **Gate extras:**
  - with the seeded DB, every number on Command matches a hand-computed fixture;
  - no spend/cap panel is cacheable (test on the registry);
  - estimated figures carry the label;
  - Command's first screen loads under 2.5 s on a throttled "Fast 3G" iPhone profile (measured, reported).

### M2 Mission page

1. `/missions` list (live, proposed, finished; money header) and `/missions/:id`.
2. Header, challenge and bet, scorecard against targets, step flow with drop-off connectors and the
   Email/Letter split, Close card.
3. Right now with reasons and Edit/Send through `decide` (`edited_text`).
4. Firms bar + top firms → company page; mission-level decision card.
5. Ideas folded into Missions › Proposed; `/ideas` redirect switched; superseded endpoints removed.
- **Gate extras:**
  - scorecard colours flip correctly on fixtures that beat and miss each target;
  - the holdout never appears in firms lists (rule 22 test);
  - a quoted inbound message is never passed to any model call (rule 4 test).

**Not in this plan:** the Map and Agents tabs (placeholders only), the Vault/Inbox/Controls rebuilds,
and anything on frozen revenue paths.

---

## 10. Risks and known biases

- **Data honesty before v4 Phase 4:**
  - until opportunity #1 runs, most missions will be experiments with **assumed** targets, labelled;
  - the radar will be sparse beyond "found" and "researched" until real sends start;
  - empty and estimated states will be common, which is correct.
- **Place = registered office** (known bias, already logged for Phase 1). A firm registered at its
  accountant's address shows in the accountant's borough.
- **Sector from the first matching SIC code**: multi-SIC firms land in one wedge. The map version is
  stored on each row, so a change is auditable.
- **SSE on Workers**: each open stream holds a connection. Streams close after ~55 s and reconnect, and
  polling takes over on any error. If the docs show a cost or limit problem, polling-only is the
  fallback and the gate report will say so.
- **Return per £1 by sector** is noisy at small numbers. It's shown with counts and "estimated" until
  real revenue exists, and "paying best" needs a minimum spend (config).
