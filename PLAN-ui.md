# PLAN-ui — the dashboard rebuilt to match Archie's mockup

Status: **approved 2026-12-18 with Archie's answers below.** Phase 1 built (`docs/gates/ui-phase1.md`);
Phases 2–3 built together on Archie's go-ahead (`docs/gates/ui-phase2.md`). Phases 2–3 are unfrozen; Phases 4–7 stay frozen until the first 50 real
sends are out.

### Archie's answers (2026-12-18, binding)

1. **Inter:** yes.
2. **GitHub PRs (Phase 4):** approved as designed. Don't ask for the token until Phase 4 is unfrozen.
   Branch protection on `main` is on.
3. **Freeze:** Phases 1–3 unfrozen. Phases 4–7 stay frozen until the first 50 real sends are out. Until
   then Control, Workflow, Skill, Matrix and Dictation show data with no controls. The Hub's "Blocked by
   you" card lists the LIA, notice URL, booking link, letters and the £149 placeholder price, with the
   leads each one holds.
4. **Ideas:** `idea_matrix` stays a separate list labelled "4-factor (old scale)". Every 6-factor idea
   shows a RAG now, from its band (Do first = green; Big bet or Quick win = amber; Park = red), tagged
   "estimated · assumed" and computed in code. A tested idea switches to a measured RAG from the outcome
   ledger, labelled "measured". "Not tested" stays the status, not a replacement for the colour.
5. **All 18 rule conflicts:** agreed; the rule wins in every case.

Smaller questions: keep Missions, Map and Analytics for one phase under Control › Old pages, then remove
them; read the 40/30/30 split from config; desktop is one column, 720 px max, with Decisions and CRM
detail as a right-hand panel on wide screens; keep the engine paused while building.
Inputs: `docs/design/mockup/` (13 phone screens + `canvas.json`, copied from `agent-engine-ui-mockup.zip`),
`agent-engine-ui-prompt.md`, repo at `main` @ `17c97ff`.

The goal: the signed-in dashboard (behind Cloudflare Access) copies the mockup **screen for screen**:
layout, order, wording, colours and controls. Where the mockup breaks a rule, the rule wins. Each case
is listed in Q5 below. Every number in the mockup is sample data. The built screens read real values
from the API and never hardcode a figure.

---

## Questions to answer before I build (§5 of the prompt)

### Q1. Switch the font to Inter?
- **Today:** Bricolage Grotesque for headings, Instrument Sans for body text (`tokens.json` → `fonts`,
  `@fontsource/bricolage-grotesque` and `@fontsource/instrument-sans` in `apps/dashboard/package.json`).
- **The mockup:** Inter everywhere, with tabular figures so money lines up.
- **Proposal:**
  - Add `@fontsource/inter` (weights 400/500/600/700, self-hosted, no Google Fonts call) and remove the two old packages.
  - Set `fonts.display` and `fonts.body` to Inter in `tokens.json`.
  - Add `font-variant-numeric: tabular-nums` to the base style.
- **Cost:** about 100 KB of extra font files cached once; it changes the look of every page.
- **Decide:** Inter yes/no.

### Q2. How does the Worker open GitHub PRs?
Reviewed changes (anything under CODEOWNERS, or any cap or autonomy raise) become a GitHub PR that
Archie merges.

**There is already a key slot for this:** `GITHUB_AGENT_PAT` in `packages/config/src/keys.json`.
- Label: "fine-grained token for this repository only, Contents and Pull requests read/write, no Workflows".
- No playbooks and no tools are linked to it yet.
- Its note says: "PR creation stays off until Archie unfreezes brain PRs. Turn on branch protection for main first."

Proposal:
- **Token:** a fine-grained PAT you create on GitHub.
  - Repository access: `archiejenko/Agent-engine` only.
  - Permissions: Contents read/write, Pull requests read/write, Metadata read. **No** Workflows,
    Administration, Actions or Secrets.
  - Expiry: 90 days.
- **Storage:**
  - You paste the token once into the Keys page (`PUT /api/keys/GITHUB_AGENT_PAT`, write-only, rule 20).
  - The value lives in the Cloudflare Secrets Store and never in D1, logs or a model request.
  - Only `packages/infra/src/keys.ts` reads it, and only inside one new registry tool, `github_open_pr`.
- **What the tool can do:**
  - Create a branch named `control/<change-id>`, commit the changed file(s), and open a PR.
  - It **cannot** merge, approve, push to `main`, or touch `.github/`.
  - The tool checks the path list in code before anything happens.
- **Safety:** the tool is an external action, so it obeys dry-run (rule 9).
  - In dry-run it writes the PR body and the diff to the change log and marks them "simulated".
  - A real PR opens only when dry-run is off for the `control` playbook.
- **Before it goes live, you need to:** turn on branch protection for `main` (require a PR and your review,
  since CODEOWNERS already lists you).
- **Decide:** approve the token scope above, and whether PRs open for real or stay dry-run until you say so.

### Q3. Does this clash with the go-live freeze?
Yes, partly. The current state from `docs/progress.md`:
- 2026-12-04: new phases paused, except live-cutover work.
- 2026-12-05: the outbound overhaul lifted the pause for **itself only**.
- 2026-12-13: Phase 5 approved. **"No new features; next is Archie's go-live."**
- Departments step 1 since then, built and stopped for you.

What that means for each phase of this plan:

| Phase | What it is | Clash? |
|---|---|---|
| 1–2 | New look over existing routes | Frontend only, no new tables, no new behaviour. Low risk, but it is still new work during a freeze. |
| 3 | New read-only routes (A) | Reads only. Small clash. |
| 4 | Control layer (B) | New tables, a new way to change config, and a GitHub tool. **Clashes.** It touches the safety-layer edges (rule 14). |
| 5 | Model harness (C) | Replaces decision D3, adds a new provider adapter, changes cost maths. **Clashes.** |
| 6 | Ideas (D) | New write route and a scoring change. Clashes a little. |
| 7 | Dictation (E) + skill reviewer (F) | A new agent and new spend. **Clashes.** |

**Recommendation:**
- Lift the freeze for **Phases 1–3 only** (look, shell and read-only routes). They help you watch the go-live and change no behaviour.
- Keep Phases 4–7 frozen until the first 50 real sends are out.
- Until then, the Control, Workflow, Skill, Matrix and Dictation screens ship as **read-only views** with an "arrives in Phase N" note in place of the controls.
- **Decide:** which phases are unfrozen.

### Q4. How do idea scores change?
Good news: most of what the mockup wants already exists.
- **Seed ideas** (`seed_ideas` table, ids `I…`, `brain/ideas/seed-500.csv`) **already use exactly the six-factor
  score** in the prompt:
  - The weights are autonomy 25, speed to £ 20, demand 20, margin 15, ease 10, low risk 10 (`IDEA_WEIGHTS` in `packages/infra/src/ideas.ts`).
  - The bands are already the mockup's 2×2. Value = mean(demand, margin) ≥ 4; feasibility = mean(autonomy, speed, ease, low risk) ≥ 4. That gives Do first / Big bet / Quick win / Park (`ideaMatrix()`).
  - **So no scoring change is needed for these.**
- **Ranked ideas** (`idea_matrix` table, ids `R…`, migration `core/0024`) use a **different four-factor** score: fit, speed to £, demand and solo-build, max 20.
  - Proposal: **keep the table and its four columns as they are** (they are your own estimates; rule 23).
  - Show those ideas on the Ideas screen marked "4-factor (old scale)", without a 6-factor score.
  - Add the two missing factors only when you score them yourself through the new Add/Edit form. That saves a new 6-factor row and keeps the old one for history.
  - Nothing is converted or invented automatically.
- **New:**
  - `POST /api/ideas` writes a new `I`-style idea with your six scores. It is labelled `score_source = 'owner'`; today's rows say `'estimate'`.
  - The score and band are always computed in code.
  - The **RAG** (red/amber/green) column comes only from measured test results (replies or payments in the outcome ledger). With no test it shows "Not tested" and never a guessed colour.
- **Migration:** `core/00xx_ideas_owner_scores.sql`. It widens the `score_source` CHECK to allow `'owner'`, and adds `created_by` and `test_ticket_id`.
- **Decide:** keep `idea_matrix` as a separate 4-factor list (recommended), or convert it (needs your 2 extra scores for every row).

### Q5. Where the mockup contradicts a rule or the data model (the rule wins)
| # | Screen | Mockup shows | Rule / fact | What the build does |
|---|---|---|---|---|
| 1 | Hub top strip | "Sample data" always on | Simulated data is off by default and never mixed into real totals | "Sample data" pill shows **only** when you turn simulated data on; totals then split real and sample |
| 2 | Hub, Decisions | Approve/Reject inline on cards | Rule 18: one decisions queue | The buttons call `POST /api/decisions/:id/decide`; no card keeps its own state |
| 3 | Decisions | Defaulted items in a banner | Rule 19 | The wording is "defaulted (safe default: nothing sent, nothing spent)"; **never** "approved" |
| 4 | Agent | Model radio + "Switch" with typed confirm | Model change = a `model_switch` decision, eval first | "Switch" **opens a decision** (with eval result + monthly cost); nothing changes until you decide it |
| 5 | Agent / Matrix | DeepSeek listed, greyed | Personal data can't go to the DeepSeek first-party API | Shown disabled with the reason; blocked in code too (not just greyed) |
| 6 | Matrix | 22 sample models (GPT-6, etc.) | Rule 4; only real priced models | Rows come from `models.json`; costs computed in code from tokens × price × FX; unknown prices show "no price" |
| 7 | Workflow | "Autonomy L2", "sends per inbox" edited inline | Rule 14; raises are reviewed | Shown with a "Reviewed" tag: saving opens a PR/decision; only **lowering** a cap is instant |
| 8 | Control | Kill switch as a toggle | Kill needs typed confirmation; agents can't touch it | Keeps the existing typed confirmation; voice/agents can't reach it |
| 9 | Skill | A skill edit can change tools/cap | A skill can never add tools or raise its own cap | Skill editor can edit text only; tools/cap fields are read-only; the compiler rejects a diff that adds them |
| 10 | Dictation | Voice can confirm £ amount | Voice never approves; can't change caps, keys, kill, autonomy | Voice makes a **direction ticket**; a £ amount becomes a decision you tap to answer |
| 11 | Dictation | Gemini transcription | D3: Gemini only for icp_research/list_build | Needs your yes (Phase 7). Until then: the browser's own speech-to-text, typed text fallback |
| 12 | CRM, Pipeline, Hub funnel | Counts per stage | Rule 22: holdout hidden | Holdout rows removed from every list **and** every count; small "holdout hidden" note |
| 13 | Ideas | Scores with no tag | Rule 23 | "assumed" tag on every estimate score until you sign it |
| 14 | Hub agents | 8 agents incl. Skill reviewer | `agents.json` has 7 | Skill reviewer shows only after Phase 7 adds it; list is read from config, not fixed |
| 15 | Money | One "revenue vs spend" line | Simulated spend never mixed into real | Two series: real and simulated, labelled; simulated hidden by default |
| 16 | All | Status by colour only | Colour never the only signal | Every pill has a word (Healthy / At risk / Capped …) and an icon |
| 17 | Hub, Decisions | "Answered on Telegram" | Telegram answers go through the same path | Shown as the decision's channel, read from `owner_approvals` |
| 18 | Money | "Record a top-up" | Top-ups are ticket_budget decisions | The button opens the existing top-up decision, not a direct write |

---

## 1. The look and the shell (shared by every screen)

- **Tokens:** edit `packages/config/src/tokens.json` only, then run `pnpm gen:tokens`.
  - Light theme: white background, blue `#1D4ED8` for actions, ink `#0F172A`, muted `#475569`, lines `#E2E8F0`, tint `#EFF6FF`.
  - Status pairs: green `#166534`/`#DCFCE7`, amber `#92400E`/`#FEF3C7`, red `#991B1B`/`#FEE2E2`.
  - The existing contrast test (`packages/config`) and the freshness test (`tests/os-tokens.test.ts`) must pass, and every text/background pair must meet WCAG AA.
- **Bottom tabs** (`apps/dashboard/src/os/routes.ts`): **Hub, Agents, CRM, Money, Sources** replace
  Command/Missions/Map/Agents/More. Old paths redirect so bookmarks still work:

  | Old page | New home |
  |---|---|
  | Command | Hub |
  | Missions, Map, Outbound plan, Research, Queue | CRM › Health (Pipeline) |
  | Inbox | Hub › Needs you, and Decisions |
  | Analytics | Money |
  | Vault | Sources › Vault |
  | Ideas, Board | CRM › Ideas |
  | Keys, Inboxes, Controls | Control |

  The `NAV` export, `os-shell.test.ts` and the v3-gate nav check are updated to the new list.
- **Top bar** (`os/Shell.tsx`):
  - Logo.
  - Decisions bell with the count from `/api/decisions`.
  - Control icon.
  - Engine pill (Dry run / Live / Paused / Stopped, from `/api/controls` and `/api/runtime`).
  - "Sample data" pill (only when simulated data is on).
  - A dry-run banner on every screen while dry-run is on.
- **Mic button:** a floating button that opens Dictation. Until Phase 7 it opens a text box that files a direction ticket.
- **Build order inside each screen:** the empty state first, then dry-run, then filled.

## 2. Screens: what exists and what's new

| Screen (mockup file) | Tab | Existing routes it uses | New routes |
|---|---|---|---|
| Hub (`Main`) | Hub | `/api/home`, `/api/decisions`, `/api/controls`, `/api/budgets`, `/api/economics`, `/api/analytics/outbound`, `/api/outbound/plan` | `/api/agents`, `/api/pipeline/health`, `/api/blocked` (Phase 3) |
| Agent (`Agent`) | Agents | `/api/analytics/outbound` (spend by agent), `/api/live/recent`, `/api/controls` | `/api/agents/:id` (Phase 3); model switch + history (Phase 5) |
| Matrix (`Matrix`) | Agents › Models | none | `/api/models/matrix` (Phase 5) |
| Money (`Money`) | Money | `/api/budgets`, `/api/economics`, `/api/analytics/outbound`, `/api/revenue/manual`, `/api/ledger` | reservations next to spend (Phase 3, extends `/api/budgets`) |
| CRM · Health (`Pipeline`) | CRM | `/api/outbound/missions`, `/api/outbound/queue`, `/api/analytics/outbound`, `/api/crm` | `/api/pipeline/health` (Phase 3) |
| CRM · Companies (`CRM`) | CRM | `/api/crm`, `/api/crm/:id`, `/api/crm.csv`, `/api/outbound/crm/:business_id`, `/api/suppressions`, `/api/facts` | `/api/trace/:ref` for "Why?" (Phase 3) |
| CRM · Ideas (`Ideas`) | CRM | `/api/vault/ideas`, `/api/vault/ideas/matrix`, `/api/ideas`, `/api/ideas/:card` | `POST /api/ideas` (new idea), RAG from tests (Phase 6) |
| Decisions (`Decisions`) | bell | `/api/decisions`, `/api/decisions/:id/decide`, `/api/owner-approvals` | none |
| Sources (`Sources`) | Sources | `/api/sources`, `/api/claims`, `/api/facts`, `/api/vault` | `/api/trace/:ref` (Phase 3) |
| Dictation (`Dictation`) | mic | none | `POST /api/directions` (Phase 7) |
| Control (`Control`) | top-bar icon | `/api/controls`, `/api/controls/kill`, `/api/controls/queue`, `/api/keys`, `/api/inboxes` | `/api/control/layers`, `/api/control/changes`, freeze, rollback (Phase 4) |
| Workflow (`Workflow`) | Control › layer | `/api/plans/:graph` | `/api/control/overrides` (Phase 4) |
| Skill editor (`Skill`) | Control › skill | none | `/api/skills/:name/*` (Phase 4) |

## 3. Backend, grouped by risk

- **A. Read-only (Phase 3).**
  - `GET /api/agents` and `/api/agents/:id`: config `agents.json` + today's spend + last actions + state (Acting/Idle/Capped). Capped = the daily cap is hit.
  - `GET /api/pipeline/health`: stage counts and health per campaign. Healthy / At risk / Too early come from fixed thresholds in config, computed in code.
  - `GET /api/trace/:ref`: reasons → facts → claims → sources, with lanes.
  - `GET /api/blocked`: what's waiting on you, and since when.
  - `/api/budgets` gains `held` (open reservations) next to `spent`.
  - Core, facts and telemetry are read separately and joined in TypeScript, never in SQL (`placement.ts` test).
  - Holdout is excluded in the query layer.
- **B. Control layer (Phase 4).**
  - New core tables: `config_overrides` (file, version, json, author, before, after, created_at, active) and `control_freezes`.
  - Config loaders read override-over-file, validated by the same Zod schema.
  - Rollback = activate an earlier version.
  - Lowering a cap is instant. Raising a cap or autonomy, or anything on a CODEOWNERS path, goes through `github_open_pr` (Q2) plus a decision.
  - Skills get `skill_versions` (rollout 10/25/50/100%, pin, eval score, auto-rollback below 85%). A skill diff that adds tools or raises a cap is rejected by the compiler.
  - The safety layer (rule 14 list) can never be overridden from the dashboard. A test checks each path.
- **C. Model harness (Phase 5).**
  - A model registry in `models.json` holding versioned prices, region and `personal_data_allowed`.
  - One OpenAI-compatible adapter behind `ModelClient`.
  - A per-agent model, plus a named fallback, changed only by a `model_switch` decision after an eval (`eval:nodes`, `node_evals` budget).
  - Holds are priced with the selected model.
  - A personal-data rule in code: DeepSeek first-party is refused.
  - **This replaces decision D3**, and it needs your sign-off (logged in `docs/decisions.md`).
- **D. Ideas (Phase 6).** See Q4.
- **E. Dictation (Phase 7).**
  - `POST /api/directions` creates a `direction` ticket. It needs a new `ticket-routing.json` rule `^direction:` → `directions:{month}`.
  - A new `directions` system budget of £5/month, **assumed**.
  - Directions can't change caps, keys, kill or autonomy (code + test).
- **F. Skill reviewer (Phase 7).**
  - An 8th agent in `agents.json`, running weekly.
  - Proposes skill diffs and model switches only as decisions.
  - Graded on held-out evals it can't read (rule 13; it gets no tool that reads `evals/`).

## 4. Phases and gates

Each gate needs:
1. `pnpm check` green.
2. A test for every new route and rule.
3. Screenshots at 390 px and 1440 px of every changed page, seeded and empty, in `docs/screens/`
   (the existing naming: `dashboard-<page>-<width>-light.png`, `-empty-`).
4. The `mobile-layout` no-sideways-scroll test passing for every new path.
5. A gate note in `docs/gates/ui-phaseN.md`.

**Then I stop for your review.**

| Phase | Builds | Main files | Migrations | Tests added |
|---|---|---|---|---|
| 1 | Theme, Inter, shell, tabs, Hub (over existing routes; missing tiles show an empty state) | `tokens.json`, `gen-tokens` output, `os/routes.ts`, `os/Shell.tsx`, `os/os.css`, new `ui/` components (Card, Pill, Tile, Bar, ListRow, Tabs), `pages/Hub.tsx`, `App.tsx` | none | tokens + contrast, tab/redirect map, dry-run banner on every page, colour-plus-word pills, Hub empty + seeded, no "Sample data" by default |
| 2 | Agents (list), Money, CRM (Health, Companies, Ideas read-only), Decisions, Sources | `pages/*.tsx` (replace Legacy pages one by one; old files removed when replaced) | none | holdout hidden in lists **and** counts, defaulted wording, every decide goes through `/decide`, simulated split on Money |
| 3 | Read-only routes A; Hub/Agent/Pipeline/Sources use them | `apps/api/src/ui-routes.ts`, `packages/storage/src/*` read queries | none (reads only) | one test per route, no cross-database SQL, holdout excluded, numbers computed in code |
| 4 | Control layer B; Control, Workflow, Skill screens | `packages/infra/src/control.ts`, `github_open_pr` tool, loaders | core: `config_overrides`, `control_freezes`, `skill_versions` | lower-instant/raise-reviewed, rollback, freeze, rule-14 paths refused, skill can't add tools, PR tool dry-run |
| 5 | Model harness C; Matrix; Agent model toggle | `models.json`, `packages/infra/src/models/*`, OpenAI-compatible adapter | core: `agent_models` | DeepSeek refused, switch only via decision, eval before switch, prices versioned |
| 6 | Ideas D: add form, live score, RAG from tests, "test £4 cap" | `pages/Ideas.tsx`, `apps/api` ideas route | core: `ideas_owner_scores` | score/band computed in code = existing function, RAG only from ledger, assumed tags |
| 7 | Dictation E + skill reviewer F | `pages/Dictation.tsx`, directions route, `agents.json`, `ticket-routing.json`, `system-budgets.json` | none expected | voice can't approve or change safety layer, budget refuses past £5, reviewer can't read held-out evals |

## 5. Smaller open questions
1. Should **Missions, Map and Analytics** be removed (their content folded into Pipeline and Money as above), or kept under Control › "Old pages" for a while? Recommendation: keep them for one phase, then remove.
2. Hub "Lead sources 40/30/30": does it come from the current campaign allocation (`allocator.json`) and read the share from config? (I assume yes.)
3. The desktop (1440 px) layout isn't in the mockup. Proposal: the same single column, max 720 px wide and centred, with the Decisions and CRM detail as a right-hand panel on wide screens.
4. Engine background work is **still paused** (cron cleared, `ae-jobs` delivery paused since 2026-12-18). Should it stay paused while I build? Building doesn't need it.
