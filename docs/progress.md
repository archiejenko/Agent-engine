# Progress (for resuming in a new session)

Read `CLAUDE.md`, then this file, then `docs/live-cutover.md`.

**v2 (2026-11-16):** the 2026-11-10 freeze is lifted for **v2 Milestone A only** (dry-run). Milestone B stays frozen until real outcomes exist. Plan and gate reports: `brain/build-reports/`. Archie runs cutover Stages 1–5 in parallel. **Milestone A is done and the build is STOPPED** at `brain/build-reports/v2-milestone-a.md`, waiting for Archie.

**Status:** keyless build of Phases 0–5 COMPLETE, plus the 2026-11-09 pre-cutover changes (official x402 middleware, 90-day website shelf life, `sme_letter`). Next: live cutover (`docs/live-cutover.md`, ordered by time to cash), led by Archie.

**Mode:** keyless build of Phases 2–5 (approved 2026-11-08). No gate stops; synthetic gate report per
phase; commit + push per phase with CI green. Branch then: `claude/nifty-curie-91l1nq` (the trunk is `main` from 2026-12-15).

| Phase | Status |
|---|---|
| 0 Foundations | built; Cloudflare deploy live-pending |
| 1 Verification on open data | built; synthetic gate passed; live run pending |
| 1b Archie's changes (period-dated facts, header rate limiter, streaming plan) | done |
| 2 Lead gen to drafts | built; synthetic gate passed (`docs/gates/phase2.md`); live pending |
| 3 Measurement | built; synthetic gate passed (`docs/gates/phase3.md`); live pending |
| 4 x402 check | built; synthetic gate passed (`docs/gates/phase4.md`); live pending |
| 5 Alerts, human check, autonomy | built; synthetic gate passed (`docs/gates/phase5.md`); live pending |

## Log
- 2026-11-08: period-dated facts (no decay), header-driven rate limiter, Phases 2–5 plan written.
- 2026-11-08: Phase 2 checkpoint — ports package (model/web/email/queue fakes; real Anthropic adapter at @ae/ports/anthropic), models.json, migration 0003, website ingestion with guardrail tests.
- 2026-11-08: Phase 2 complete — signals, framework note, module runner, explanations, review queue (API + dashboard), tasks/tool registry/controls/runner, sme_outreach L0, agent runner service, real web adapters; gate passed on synthetic data.
- 2026-11-08: Phase 3 complete — golden set + accuracy/calibration, drift monitoring with source pause, human override, outcomes API, backtester with look-ahead guard, pilot→live promotion, weight suggestions (accept/reject), digests + margin report, nightly re-verification, Metrics + Golden dashboard pages; gate passed on synthetic data.
- 2026-11-08: Phase 4 complete — company check product (open lane only, per-field confidence, risk flags), x402 v2 gate (verify → work → settle), fake + real facilitators, premium live re-check, request log + payments ledger, x402_discovery module, blind verifier with adaptive sampling, Streaming API consumer (fake + real); gate passed on synthetic data.
- 2026-11-08: Phase 5 complete — watches + change alerts (webhook/email, idempotent), human report via Stripe Checkout (webhook signature check, idempotent), sme_outreach at L1 with send under guardrails (role address on own domain, company-type rule, suppression list incl. domain, sender identity + opt-out, follow-ups), inbox processing (replies stop follow-ups, opt-outs suppress), autonomy stats/suggestions + demotion on breach, Controls dashboard page, bundled playbooks for the Worker, Stripe wired in the Worker behind secrets + kill switch; gate passed on synthetic data.
- 2026-11-09: pre-cutover changes — x402 on the official @x402/hono middleware (verify → handler → settle on success), fake facilitator with nonce + validity-window checks, EIP-712 domain in config; site-level website facts hold 90 days (Phase 2 gate rerun); new `sme_letter` playbook (L0): demo homepage (noindex) + print-ready PDF letter with QR, weekly print batch approval, accountant-address flags, letter opt-outs; Claude adapter sends fallbacks only where supported; live-cutover reordered by time to cash.
- 2026-11-09: sme_letter additions — fixed "Sample prepared by EJTECH Ltd, not affiliated with <company>" banner, no imagery (test + CSP), demo pages expire 30 days after batch approval (410 "This sample has expired."), one-line opt-out on every letter (reply email quoting a code, or short URL /stop/<code>) feeding the shared suppression list.
- 2026-11-10: screenshot-review fixes — trading disclosures on every outbound template (tested), copy rules in prompts v2 + checker, 90-day per-company contact cooldown across email/letters, print+postage in letter task cost (outside the daily caps), SIC-based demo copy, drift (3 complete runs, partial runs ignored, resume closes alert), x402_discovery read-only, dashboard mobile/tabs/labels/empty states/Controls banner with a Playwright no-sideways-scroll test in CI; gates 1–5 rerun; screenshots re-captured (docs/screens).
- 2026-11-10: last pre-cutover fixes — cooldown shown on leads (approve disabled with dates), one daily digest alert for blocked duplicates, Overview "Today" panel; then feature freeze.
- 2026-11-16: v2 plan approved (D1–D7); Milestone A build started.
- 2026-11-16: v2 Phase 1 gate passed (synthetic): outcome ledger, cohorts + blind holdout, EV gate on priors, demo-page visits, unit economics with review minutes. Report: brain/build-reports/v2-phase-1.md.
- 2026-11-16: v2 Phase 2 gate passed: Workers runtime (cron → queue + DLQ, workflow engine, recorded external effects, change-feed DO with polling fallback, trigger rules, health page). CH streaming adapter deferred (docs blocked). Report: brain/build-reports/v2-phase-2.md.
- 2026-11-16: v2 Phase 3 gate passed: reserve/settle budgets in a Durable Object, S-tiers and L3 behind recorded owner approvals, weekly explore share. Report: brain/build-reports/v2-phase-3.md.
- 2026-11-16: v2 Phase 4 gate passed (test mode): claim this site (setup + monthly), fulfilment workflow with details form and publish approval, replay/cancel safety, post_reply (L0). Real Stripe subscription call deferred (docs blocked). Report: brain/build-reports/v2-phase-4.md.
- 2026-11-16: **v2 Milestone A complete — STOPPED for Archie.** Report: brain/build-reports/v2-milestone-a.md (gates, config values needing real numbers, legal questions, updated cutover checklist). Milestone B frozen.
- 2026-11-16: v3 plan written (no code): brain/build-reports/v3-plan.md. Waiting for Archie's approval before Milestone C.
- 2026-11-27: v4 plan approved with amendments (PLAN.md). **v4 Phase 1 built (vault schema + source registry); gate 10/10 (`docs/gates/v4-phase1.md`). STOPPED for Archie.** Report: brain/build-reports/v4-phase1.md.
- 2026-11-28: before v4 Phase 2: build reports out of the Worker bundle, CI tests the regenerated bundle, `pnpm cf:deploy` rehearses migrations on a copy of prod D1 first. **v4 Phase 2 built (guardrail layer + paid_own_use end to end); gate 17/17 (`docs/gates/v4-phase2.md`). STOPPED for Archie.** Report: brain/build-reports/v4-phase2.md.
- 2026-12-01: **Integrations Phase I0 (plan only): `brain/build-reports/integrations-plan.md`. STOPPED for Archie** (6 decisions). v4 Phase 2 was approved 2026-11-30; v4 Phase 3 is next.
- 2026-12-01: integrations plan approved (all six decisions + Archie's four additions). **Integrations I1 built (MCP port, integrations.json + schema pinning, keys, Exa source, registry fixes: `spends`, `max_cost_gbp`, untrusted on replay); gate 12/12 (`docs/gates/integrations-I1.md`). STOPPED for Archie.** Next: I2 (Exa first; needs EXA_API_KEY and a pinning run).
- 2026-12-01: I1 approved. Archie's two fixes (send_email accepts paid_own_use; variable-cost tools effect-recorded, cap passed to Apify in USD rounded down) and **I2 (Exa only: argument limits, parsers, drift, no people searches) built; gate 13/13 (`docs/gates/integrations-I2.md`). STOPPED for Archie.** Next: I3 (Smartlead, inside v4 Phase 3). Exa goes live after Archie's pinning run.
- 2026-12-02: I2 approved; **v4 Phase 3 built (core nodes in `@ae/nodes`, Batch API + prompt caching, ten eval sets, Smartlead as the email adapters with the queued-lead pull and tracking off, decision-gated backfill); gate 22/22 (`docs/gates/v4-phase3.md`). STOPPED for Archie.** Report: brain/build-reports/v4-phase3.md.
- 2026-12-03: v4 Phase 3 approved with five additions. **v4 Phase 4 built (additions 1–5; opportunity config, compiler and lifecycle; opportunity #1 signed by one card; 50-touch dry-run smoke through the compiled graph); gate `docs/gates/v4-phase4.md`. STOPPED for Archie.** Report: brain/build-reports/v4-phase4.md. Open: footer opt-out wording; hosting compiled graphs in the Workers runtime before the live step.
- 2026-12-03: v4 Phase 4 approved. Footer reworded (both texts pass the unchanged UK pack); sales-linked precondition before `distribute` (tested). **v4 Phase 4b built (compiled opportunity graphs hosted on the `graph_run` workflow, the "Email draft" card, approved leads → touches behind OPPORTUNITY_GRAPH_ENABLED, 50 hosted dry-run sends); gate `docs/gates/v4-phase4b.md`. STOPPED for Archie.** Report: brain/build-reports/v4-phase4b.md.
- 2026-12-04: v4 Phase 4b approved. UK opt-out rule normalises quote marks (`uk.opt_out` v2, approved pack change); footer and Smartlead text reworded ('stop', "I won't"). **v4 Phase 4c built (sales linked to opportunities: every payment recorded as a sale and attributed, per-email checkout links, lifecycle money from linked sales only, the wire test that opens `distribute`); gate `docs/gates/v4-phase4c.md`. STOPPED for Archie.** Report: brain/build-reports/v4-phase4c.md.
- 2026-12-04: v4 Phase 4c approved (public offer page conditions tested; interested reply → checkout-link reply draft). **v4 Phase 5 built (cost kinds + P&L per opportunity, price-arm bandit, advisory portfolio split, per-node autonomy ladder); gate `docs/gates/v4-phase5.md`. STOPPED for Archie.** Report: brain/build-reports/v4-phase5.md. Open: S2 sample review, assumed allocator numbers.
- 2026-12-04: **v4 Phase 5 approved.** Follow-up built: S2 locked until 50 real sends / edits ≤ 10% / zero comply, verify and complaint breaches (real sends only), 20% post-send Sample review card at S2, ranking prior 1 in 300, split advice-only until two opportunities have real revenue; gate re-run (10/10). **New phases PAUSED (Archie): next work is only what the live cutover needs (Stages 6/6b, the offer-page hostname) so the first 50 real sends can go out when warm-up finishes.**
- 2026-12-05: outbound overhaul approved (PLAN-outbound.md, D1–D9). **Phase 0: integrations + prod-first-load branches merged; full suite 1,219/1,219; prod-copy rehearsal passed** (`docs/gates/outbound-phase-0.md`, tag `outbound-phase-0`). New-phase pause lifted for this overhaul.
- 2026-12-05: **Outbound Phase 1 (Foundations) passed**: migrations core 0040–0044 / facts 0007 / telemetry 0006, outbound contracts, offers (web_build only ready), treg + NeverBounce + Gemini behind the registry (every paid tool capped and effect-recorded), CRM on business_id with stage `mapped`; 160 files / 1,268 tests; gate 12/12 (`docs/gates/outbound-phase-1.md`).
- 2026-12-05: **Outbound Phase 2 (Market Map) passed**: 240 cells (GM + Tampa Bay × 20 Maps categories) with registry counts, `map_cell@1` (strict parser, £50 budget, £1.50 provider hold, effect-recorded start, delta signals), mapper job (spends only when allowed and connected), Map tab with cell sheet; 163 files / 1,308 tests; gate 11/11 (`docs/gates/outbound-phase-2.md`).
- 2026-12-05: **Outbound Phase 3 (plan generator + hard gate) passed**: allocation gate at every entry point (registry, runner, touch start, `allocation_gate` graph node required by the compiler, send@1), hard-gate test 7/7 with zero footprint, `plan_generate@1` (deterministic, £0, eval set) on the cron, plan card with keep / narrow / leave out answered only through `/decide`; 167 files / 1,342 tests; gate 7/7 (`docs/gates/outbound-phase-3.md`). Opportunity #1 sends nothing until Phase 4 gives it an allocation.
- 2026-12-05: **Outbound Phase 4 (three origins) passed**: `icp_research@1` and `list_build@1` on Gemini (grounded env, no tools; quotes must be on the page; ≤ 5 calls per URL), one shared dedupe order with quarantine (map_cell too), 200 cross-origin golden pairs (precision 1.0), cross-feeding (signal origins, listing signals, candidate ICPs, signal priority, scrape list), research asked and approved only through `/decide`, Research page at 390 px; 170 files / 1,372 tests; gate 9/9, CI green (`docs/gates/outbound-phase-4.md`). Opportunity #1's `origin = signal` version moves to Phase 5.
- 2026-12-05: **Outbound Phase 5 (send rules + offers) passed**: market packs uk@2/us@2 (6 new rules, recipient pre-check), routing in code (email / letter / held), `contacts_find@1`, `verify_email@1` and `report@1` on a tools-only env behind the allocation gate (report only after verify = valid + pre-check), `next_best_offer@1`, the pull-based queue (7 days of inbox capacity, 40/30/30, held reasons counted), arms cap 6 at approval, opportunity #1 signal version for Archie to sign, migration core 0045, Send queue page at 390 px; 172 files / 1,426 tests; gate 11/11, CI green (`docs/gates/outbound-phase-5.md`). Named-person sends wait for an LIA.

- 2026-12-05: **Outbound Phase 6 (send and reply) passed**: every send carries origin, contact, offer and (named person) the LIA (refused twice without it), capacity from the inboxes by the sender's own rule, the I3 suite unchanged, reply classification each 5-minute tick, `answer_reply@1` from verified facts only (all or nothing; pricing to Archie first), opt-out holds the waiting lead, positive → booking/checkout, reply ladder (D5), customer accounts with one cross-sell per 60 days, origin bandit after 200 real sends per origin; 174 files / 1,462 tests; gate 9/9, CI green (`docs/gates/outbound-phase-6.md`).
- 2026-12-06: **Outbound Phase 7 (cockpit) built, NOT passed: stopped on a rule conflict.** Missions with the funnel and cost per step, Tracks, the CRM row's outbound panel, Command's headline and KPIs, and held leads batched into one card per campaign per day (`outbound_held`, answered only through `/decide`). 177 files / 1,491 tests; gate checks 7/7. The end-to-end send is refused by `send_email`'s existing contact-policy and own-domain rules for Maps-found, no-website businesses. Archie to choose A/B/C (`docs/gates/outbound-phase-7.md`). No tag.

- 2026-12-07: **Outbound Phase 7 (cockpit + end to end) passed** after Archie's D10 (business-controlled domain + UK/US split) and D11 (named-person switch): packs uk@3/us@3, `treg_local_business` contact policy, letters for UK businesses with no business-controlled email (off in config), US published free-mail with basis `business_published_address`, named people only with LIA + live Article 14 page + CH match + valid contact; migration core 0046. E2E: Alpha sent (dry run), Beta held, Dave's never touched, Gamma lettered, Joe's (US) sent. 178 files / 1,514 tests; gate 10/10, CI green (`docs/gates/outbound-phase-7.md`).
- 2026-12-07: **Phase 7 follow-up (Archie's acceptance):** us.opt_out v2 (quote normalisation, standard footer passes the US pack); D12 US contacts (pack us@4: listing addresses are business addresses; finder named contacts need NeverBounce valid + finder mailbox check + confidence ≥ 0.9 + provenance; facts migration 0009); letters on per campaign at Phase 9; browser tests one file at a time after the rest (no retries). 180 files / 1,533 tests (two clean runs); gate 7 13/13.
- 2026-12-07: **Phase 8 step 0 (no spend), Archie's decisions:** threshold 0.9 confirmed; **bias #50 fixed** (US: treg domain people search by the campaign's primary then backup title, then the finder; only under D12; £0.04 per call, ≤ 2 searches + 1 find per business); **real treg, NeverBounce and Gemini clients wired into the Worker** behind the kill switches (Gemini research now checks them too); with keys saved and switches on, a fetch spy sees zero calls. Preflight card ready (`docs/gates/outbound-phase-8-preflight.md`): production has no Companies House companies or outbound tables yet. **STOPPED for Archie's approval before any spend.**
- 2026-12-07: **Phase 8 preflight approved with changes (Archie):** A. 33 standing cells, £49.50; UK cells wait for Companies House data per borough ("waiting for CH data"), US may run first; `map_cells` spends nothing unless every preflight check passes (Map page panel, `GET /api/map/preflight`). B. `market_map` S2 (£25/day) for Phase 8 only by Archie's recorded raise, auto-reverting to S0 when Phase 8 ends (30-day backstop); £20 global unchanged. C. US titles Owner/President. US cost per business metric for Gate A. No spend. **Waiting for Archie's setup list; mapping starts only when the preflight passes on production.**
- 2026-12-08: **Phase 8 preflight tightened (Archie):** all six other spending playbooks' own switches (sme_outreach, lead_letter, claim_site, lead_enrich, icp_research, list_build) must be ON, each required; only market_map may run. "End Phase 8" button with typed confirmation on the Map page (390 px checked). No spend. **Waiting for Archie's setup list.**
- 2026-12-09: **End Phase 8 also stops mapping (Archie):** the button records the end and turns market_map's kill switch ON in one batch; map_cell now checks the switches before any Maps call (the free validate call used to get through). Zero map calls after ending, even with budget left. No spend. **Waiting for Archie's setup list.**
- 2026-12-09: **End Phase 8 cancels in-flight mapping (Archie):** running mapping jobs are recorded as cancelled in the same batch as the kill switch and phase end (records kept, cap counted as spent, migration core 0047); switching market_map back on never resumes them and the Phase 8 config maps nothing more: new mapping only from a newly approved plan. No spend. **Waiting for Archie's setup list.**
- 2026-12-12: **Backlog (Archie):** no more changes before Gate A; "approval step for a new mapping plan (replaces Phase 8 settings)" added to `PLAN-outbound.md` §14 for after Gate A. Waiting for Archie's setup list.
- 2026-12-12: **Go-live gaps closed (Archie):**
  - `prod:first-load` needs the global and market_map switches ON (start and every chunk), and holds a lock that stops all mapping until the load is verified.
  - treg source row seeded (facts 0010), Connect/Disconnect on Controls → Sources (typed confirm, 390 px).
  - Secrets Store bindings for the three pilot keys; deploy refuses while the IDs are placeholders.
  - Runbook `docs/runbooks/outbound-go-live.md` updated (A → B → C → D).
  - No spend. **Waiting for Archie's setup.**
- 2026-12-12: **Core build step 0 + Phase 1 (ticket layer):**
  - The outbound branch was merged in, and the full suite was green.
  - Tickets and their append-only event log (core 0048), with a state machine that is the only way a status changes.
  - Approval goes through the existing decisions queue (ticket link, channel, comment).
  - Idea cards are mirrored as tickets, and the Ideas feed reads them. There are read-only ticket API routes.
  - Gate: `pnpm gate:core --phase 1` → `docs/gates/core-phase1.md`. No spend. **Waiting for Archie's review.**
- 2026-12-13: **Core build Phase 2 (orchestration glue):**
  - Every task hangs off a ticket (routing config, database trigger, core 0049).
  - Ticket caps block the ticket and ask Archie through one `ticket_budget` decision.
  - Seven named agents, each with a daily cap. The global cap stays the ceiling.
  - Every model call holds its worst case first.
  - Every cost row names its ticket, agent and provider.
  - Graphs are pinned to their ticket; run errors are scrubbed.
  - Gate: `pnpm gate:core --phase 2` → `docs/gates/core-phase2.md`. No spend. **Waiting for Archie's review.**
- 2026-12-13: **Phase 2 approved.**
  - S2 set to £20 a day (mapping cap = the global cap).
  - Watcher and fixer deny-list, and no model calls in watcher checks, added to the plan.
  - Telegram docs read; Phase 3 plan written (`brain/build-reports/core-phase3-telegram-plan.md`).
  - No spend. **Waiting for Archie's review of the Phase 3 plan.**

- 2026-12-13: **Core build Phase 3 (Telegram approvals):**
  - Decision cards, alerts and an 08:00 London digest go to Archie's chat. Buttons decide through the
    one decisions path, under the T1 policy enforced in `decide()`.
  - Commands: `/status /pending /spend /pause /resume /test /help`. Ask is answered by a metered,
    capped model call.
  - Quiet 22:00-07:00 London. Night deadlines move to 09:00 London.
  - Telegram has its own Controls switch, off by default. Migration core 0050.
  - Setup scripts and runbook: `docs/runbooks/telegram.md`.
  - Gate: `pnpm gate:core --phase 3` → `docs/gates/core-phase3.md`. Fakes only, no spend.
  - **Waiting for Archie's review, then Archie creates the bot.**
- 2026-12-13: **Phase 3 approved; three follow-ups done** (bot steps 1–4 now, Bypass narrowed to 9 routes
  with route and Access checks, Telegram £100 rolling 24h cap, assumed).
- 2026-12-13: **Core build Phase 4 (outbound wiring + analytics):**
  - Tickets: Archie's "research" answer opens an ICP research task ticket; each ICP it proposes becomes
    an idea ticket (TAM, cost to serve and to acquire, all assumed) waiting for Archie; only an approved
    ICP gets its list built; the plan card can propose an ICP campaign; each campaign Archie keeps on the
    plan card becomes a campaign ticket under its ICP, and allocation work lands on it.
  - Gemini research and list calls now write cost events (agent, provider, ticket).
  - Analytics page (More › Analytics): spend by agent, provider and ticket (today, 7 and 30 days),
    budget left, per-ICP rates, cost per verified lead / reply / positive reply, revenue vs spend, and
    manual revenue entry (core migration 0052, labelled manual, never read by learning).
  - Gate: `pnpm gate:core --phase 4` → `docs/gates/core-phase4.md` (56 lines, one per test). Fakes only,
    no spend. **Waiting for Archie's review.**
- 2026-12-13: **Phase 4 approved; decisions 1–3 done** (offer-figure card after 30 days of real data;
  Smartlead campaigns created paused and started only from the dashboard launch card, with status
  matching and mismatch incidents; x402 public routes logged in the backlog).
- 2026-12-13: **Core build Phase 5 (watcher + fixer):**
  - Model-free checks every 15 minutes, raising incident tickets.
  - The fixer uses a closed list of pause-only actions, with at most 2 attempts before it hands the
    incident to Archie.
  - The deny-list is enforced in code.
  - Each new incident gets one capped model call to explain it.
  - Core migration 0053 (provider campaigns).
  - Gate: `pnpm gate:core --phase 5` → `docs/gates/core-phase5.md` (86 lines, one per test). Fakes only,
    no spend. **Waiting for Archie's review.**
- 2026-12-13: **Phase 5 approved.** Wide fixes (the whole queue, a whole domain) now send an urgent
  Telegram alert at once. Go-live runbook: `docs/runbooks/go-live.md`. **No new features; next is
  Archie's go-live.**
- 2026-12-14: **Departments plan (audit + build order) approved:** `brain/build-reports/departments-plan.md`.
  About 60% already exists (tickets, Telegram, spend gateway, keys, reply agent, model port). Gaps: department
  spec, per-department inbox DO, timers, memory + lessons, proceed/block/defer policy, provider stats.
  No code yet: **waiting for Archie's decisions A–J** (plan §4).
- 2026-12-15: **Departments step 1 built (inbox + timers); gate 97/97 (`docs/gates/dept-step1.md`). STOPPED for
  Archie.**
  - PR 1: `departments/outbound/spec.md` (front matter + nine section headings) and its Zod loader, bundled
    for the Worker.
  - PR 2: core 0054 (`events`, `dept_runs`, `dept_run_steps`) and the `DepartmentInbox` Durable Object, one
    per department. Smartlead replies now also record an inbox event.
  - PR 3: core 0055 (`timers`), schedules from the spec, and `set_followup` in the tool registry.
  - Nothing changes in how replies are handled yet; that's step 4. Fakes only, no spend.
- 2026-12-19: **UI Phase 1 built (mockup theme, Inter, five-tab shell, Hub over `GET /api/hub`); STOPPED
  at its gate** (`docs/gates/ui-phase1.md`, screenshots `docs/screens/ui1-*.png`). Plan: `PLAN-ui.md`.
  Engine background work is still paused (cron cleared, `ae-jobs` delivery paused). Branch
  `claude/kind-dijkstra-15hf8g`; nothing deployed.
- 2026-12-20: **UI Phases 2–3 built** (Agents, Money, CRM Health/Companies/Ideas, Decisions, Sources
  and "Why?" over read-only `/api/agents`, `/api/money`, `/api/pipeline/health`, `/api/trace`); gate
  note `docs/gates/ui-phase2.md`, screenshots `docs/screens/ui2-*.png`. Phases 4–7 frozen until the
  first 50 real sends. Engine still paused; nothing deployed.
- 2026-12-20: UI Phases 2–3 gate review fixes (Needs-you ranking and grouping, names not ids, Capped
  caps, Add note and Never contact, 50 a page, bounce warning at 2%, one dry-run pill); gate note
  `docs/gates/ui-phase2.md` § Gate review fixes, screenshots `docs/screens/ui3-*.png`. PR to main for
  Archie's review; not merged, not deployed. Engine still paused.
- 2026-12-21: **Go-live checklist on the Hub** ("Blocked by you" lists every cutover step, read from
  config and storage; grey "you confirm" where nothing records a step; `golive-confirmed.json` for
  Archie's hand ticks). Gate note `docs/gates/golive-checklist.md`, screenshots
  `docs/screens/uigolive-*.png`. PR to main; not merged, not deployed. Engine still paused.
