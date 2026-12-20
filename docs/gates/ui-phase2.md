# UI Phases 2 and 3 gate: the mockup's pages and their read-only routes

Plan: `PLAN-ui.md`. Archie approved Phase 1 and asked to continue through the pages without stopping
(2026-12-19), so Phases 2 (pages) and 3 (read-only routes) were built together, with this one gate
note. Branch `claude/kind-dijkstra-15hf8g`. Nothing deployed; engine still paused; kill switch on.
Phases 4–7 stay frozen until the first 50 real sends.

## Pages (Phase 2)

| Page | Route | Mockup | Data |
|---|---|---|---|
| Agents | `#/agents` | Agent list | `GET /api/agents` |
| One agent | `#/agents/<id>` | `Agent.dc.html` | `GET /api/agents/:id` |
| Money | `#/money` | `Money.dc.html` | `GET /api/money` |
| CRM › Health | `#/crm` | `Pipeline.dc.html` | `GET /api/pipeline/health` |
| CRM › Companies | `#/crm/companies`, `#/crm/<business id>` | `CRM.dc.html` | `GET /api/crm`, `/api/crm/:id`, `/api/trace/:id` |
| CRM › Ideas | `#/crm/ideas` | `Ideas.dc.html` (read-only) | `GET /api/vault/ideas`, `/api/vault/ideas/matrix` |
| Decisions | `#/decisions` (the bell) | `Decisions.dc.html` | `GET /api/decisions`, `POST /api/decisions/:id/decide` |
| Sources | `#/sources` | `Sources.dc.html` | `GET /api/sources` |
| Why? | `#/sources/why/<business id>` | `Sources.dc.html` top half | `GET /api/trace/:id` |

Wide screens (1200 px and up): the CRM company and the Decisions "Answered recently" list sit in a
right-hand panel; everything else stays one 720 px column.

Kept for one phase under Control › Old pages: the old CRM table (`#/crm/old`), the old company page
(`#/crm/<id>/old`, with the full history and the outbound fields), the facts browser and golden-set
check (`#/crm/facts`, `#/crm/verify`). (The first version of this note said the old company page had
notes and never-contact. It didn't: neither control existed anywhere. The gate review fixes below add
both to the new company panel.)

## Read-only routes (Phase 3)

`apps/api/src/ui-routes.ts`. Every number is counted in TypeScript/SQL (rule 4). Holdout touches are
dropped before anything is counted (rule 22). Simulated rows are left out unless `?synthetic=1`, and
never reach real money. No route writes (a test posts to each and gets 404).

- **`/api/agents`, `/api/agents/:id`**: today's and 7 days' real spend against each cap; state
  (Acting / Idle / Capped, the same function as the Hub); playbooks with autonomy and stop state; the
  last 10 finished actions that belong to the agent, with their reasons and a "Why?" link.
- **`/api/money`**: runway; caps closest first with **held** (open reservations from `budget_events`,
  new storage query `heldByPlaybook`) beside spent, never added to it; 14 days of spend, live apart from
  simulated (new `dailySpend`); revenue; spend by agent; unit costs. A ticket naming the holdout or a
  cohort is never a cap line (rule 22, tested).
- **`/api/pipeline/health`**: reply rate (hidden under 100 sends, as on the Hub), cost per reply,
  positive this week, pipeline value (estimated, price assumed); six checks (queue against inbox
  capacity, lead burn, deliverability, stage age, reply → customer, lift over holdout), each Healthy /
  At risk / Too early (or Ready for the lift check) from thresholds in `missions.json › health`, all
  **assumed**; companies by stage (allocated, sent, replied, customer, held). New storage query
  `paidBusinesses` (real sales only).
- **`/api/trace/:business`**: the newest lead score's signals and rationale → verified facts → the
  claims behind them (count, conflicts, newest) → sources with tier, lane and the evidence (a quoted
  span, or a record reference). Facts exist for UK companies only so far; a US business says so.

## Ideas RAG (Archie's answer 4)

Every 6-factor idea shows a RAG from its band, computed in code (`ideaRag` in
`packages/infra/src/ideas.ts`): Do first = green, Big bet or Quick win = amber, Park = red, labelled
"estimated · assumed". "Not tested" stays the status, next to the colour. `idea_matrix` is a separate
list labelled "4-factor (old scale)" with no RAG. The measured RAG from the outcome ledger, the add
form and "test £4 cap" are Phase 6 (frozen): no idea is linked to ledger outcomes yet.

## Frozen parts shown with no controls

The agent's model (switching is Phase 5) and its playbooks (editing is Phase 4) are shown read-only,
each card marked with its phase. Sources has no connect buttons.

## Tests

- `apps/api/src/ui-routes.test.ts` (10): empty-database answers; bad input (unknown agent 404, bad
  query 400, bad business id 400); read-only; seeded world: agents (acting, capped, simulated spend
  excluded, actions only the agent's own, frozen model switch); money (caps closest first, held beside
  spent, live apart from simulated, model id); no holdout or cohort ticket as a cap; pipeline health
  (holdout reply not counted, 7 sends, 2 replies, stage counts, lead burn at risk at 8 of 15,
  thresholds from config); Why? (fact → claim → source, lane, evidence quote; US note); median; the
  band → RAG mapping for all four bands.
- `tests/os-approvals.test.ts`: tabs for the new routes; Decisions lights no tab; a defaulted
  decision says "Defaulted", never "You chose" or "approved" (rule 19).
- `tests/os-shell.test.ts`: every new page has the five tabs, the pill, no sideways scroll, seeded
  and empty; the Decisions page answers only through `/api/decisions/:id/decide` with a recorded
  approval (rule 18).
- `tests/mobile-layout.test.ts`: `/agents/researcher`, `/crm/companies`, `/crm/ideas`, `/decisions`
  added to the no-sideways-scroll sweep; the CRM panel-failure test opens the old CRM table.
- `tests/outbound-cockpit-ui.test.ts` and `tests/outbound-account-ui.test.ts`: the outbound CRM fields
  and the customer account panel are checked on the old company page.
- Rule 12 still holds: the Money page takes manual revenue through `revenueSince` in the analytics code,
  so no route reads it directly (`apps/api/src/core-phase4.test.ts`).

`pnpm check` (typecheck + lint + every test) was green before the commit that carries this note.

## Screenshots

`docs/screens/ui2-*.png` (42; list in `ui2-manifest.json`): Agents, one agent, Money, CRM Health,
Companies, a company, Ideas, Decisions, Sources and Why? at 390 and 1440 px, seeded and empty, plus
Agents with simulated data on. Seeded world: the v4 Phase 5 gate world (rows marked simulated), the
Hub fixtures and `seedPageFixtures` (a finished action, a held reservation, simulated spend, one fact).
Fixture businesses are named "Test business 0NN". Phase 1 screenshots were re-taken with the new names.

## Differences from the mockup (and why)

1. **Agent "Cost per result"** is "Cost per action": today's real spend ÷ actions finished today.
   Results per agent (e.g. passed drafts) aren't recorded per agent yet. **Pass rate** isn't shown
   for the same reason.
2. **Model compare and switch, model history, playbook toggles, "Stop this agent"**: frozen
   (Phases 4–5). Stopping still works from the engine controls.
3. **CRM "Best-fit ideas" and contacts with their state**: not shown; nothing links a company to
   ideas yet, and contact verification state lives on the old company page.
4. **"Add note" and "Never contact"**: added by the gate review (below).
5. **Decisions** use the Hub's cards (recommended answer, other answer, "if ignored"); decisions that
   must be read in full first link to the full queue.
6. **Sources** shows no per-source spend or freshness target yet (the registry doesn't hold them).
7. **USD rate line** on Money is not shown: no FX rate is stored.

## Gate review fixes (Archie, 2026-12-20: "approved with fixes")

1. **Needs you is ranked by revenue impact, then money at stake, then deadline.** The server does it
   (`GET /api/needs-you`, `apps/api/src/needs-you.ts`; rule 4). Tiers come from
   `missions.json › hub.needs_you` (config, not code): hot replies (reply cards, reply drafts,
   interested-reply cards) → campaign launches (`provider_campaign_launch`, `campaign_launch`,
   `outbound_plan`) → everything else → data checks (`quarantine`, `data_conflict`). Two or more
   low-stakes data checks (nothing at stake) collapse into one card, "N data checks · review", which
   opens `#/decisions?only=data_checks` and its cards answer one by one through the same decide path
   (rule 18). Only a hot reply gets the hot-reply style (blue border); the first card no longer does by
   position. The Decisions page uses the same order. The old `GET /api/decisions` is unchanged.
2. **No raw ticket or campaign ids.** A campaign is shown by the name on its own campaign ticket
   (e.g. "Campaign: web_build to icp buyers (UK)"); with none, "Unnamed campaign · 2477ecc1". Any other
   id in a title or summary is cut to its first 8 characters ("Customer order 6e036acd"). Applied to the
   Money caps, decision summaries (open and answered), agent action lines, the Hub's agent lines,
   held reasons in CRM Health and the company timeline's subjects. Decision ids still travel in the payload (the card needs them to answer)
   but are never shown.
3. **A cap at or over its limit** (spent plus held ≥ cap) has an amber bar (`--needs-you`) and the word
   "Capped", on Money and on the Hub's Money today card.
4. **Company panel: "Add note" and "Never contact".** Add note appends a dated line to the company's
   Vault note (`brain/companies/<id>.md`) through `PUT /api/vault/note`: a new version each time, so
   nothing is overwritten (rule 21). Never contact asks first (name, what it does, a reason is
   required; Cancel sends nothing), then goes through `POST /api/suppressions`, the one suppression
   path (a queued Smartlead lead is pulled at once). It works by UK company number; for a US or
   non-registered business the panel points to Control › Suppress (email or domain). Companies list:
   50 a page, Previous / Next, "1–50 of N · page 1 of M".
5. **Health: `bounce_at_risk` is 0.02**, so the warning comes before the 3% demotion line. The other
   thresholds are unchanged and still assumed.
6. **The dry-run pill shows once**, in the top bar's status strip. The Money page's own "Dry run" chip
   is gone.

Tests: `apps/api/src/needs-you.test.ts` (order, tiers, money, deadline, grouping, hot style, short ids,
campaign names, the route with `?group=0`, `?only=`, simulated filter, bad input, read-only);
`apps/api/src/ui-routes.test.ts` (no UUID in any cap name, "Unnamed campaign" cap, capped exactly when
used ≥ 1, bounce at 2%); `apps/api/src/explain.test.ts` (`/api/needs-you` uses indexes);
`tests/os-shell.test.ts` "gate review" (hot style only on hot replies, the data-checks list, one pill
on every new page, 50 a page with paging, Add note writes only `PUT /api/vault/note`, Never contact
sends nothing until confirmed and then only `POST /api/suppressions`).

Screenshots: `docs/screens/ui3-*.png` (390 and 1440 px) for the changed pages: Hub, Money, Decisions,
the data-checks list, Companies and a company.

## Next

Phases 4–7 are frozen until the first 50 real sends. Nothing more to build in the UI plan until then.
