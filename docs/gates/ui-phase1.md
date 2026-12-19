# UI Phase 1 gate: theme, shell, tabs and Hub

Plan: `PLAN-ui.md` (approved with Archie's answers on 2026-12-18). Branch `claude/kind-dijkstra-15hf8g`.
Nothing is deployed, the engine is still paused, and the kill switch stays on.

## What was built

| Area | What | Files |
|---|---|---|
| Look | The mockup's light theme: white background, slate ink, blue action `#1D4ED8`; status colours each with a tinted background; Inter self-hosted (`@fontsource/inter` 5.3.2, weights 400–700). Every colour is a token; `os.css` has no hex literal. | `packages/config/src/tokens.json` (v2), `os.ts`, generated `theme/tokens.css` + `tokens.ts`, `main.tsx` |
| Shell | Header: AE logo, decisions bell with the open count (synthetic hidden unless "Show simulated data" is on), Control icon. Status strip: engine pill (one or two words + status dot; the agent count is in its accessible name), Healthy / Something's broken, open incidents, and "Every send, post and charge is simulated" (or "Sample data" when simulated is on). Mic button → Dictation. Bottom bar: Hub, Agents, CRM, Money, Sources with icons. One column, 720 px max. | `os/Shell.tsx`, `os/os.css`, `os/routes.ts`, `App.tsx` |
| Routes | The five tabs. Old links redirect once (`/company/X` → `/crm/X`, `/facts` → `/crm/facts`, `/golden` → `/crm/verify`, `/more/crm…` → `/crm…`). Control holds Settings, the frozen Phase 4 card and **Old pages** (Missions, Map, Analytics, the old cockpit with its Command head, Ideas, Board, Inbox, Vault, Data quality), kept for one phase. | `os/routes.ts` |
| Hub | Blocked by you · Needs you (top 3, decisions answered only through `/api/decisions/:id/decide`) · Money today · Agents · Pipeline · Lead sources, in the mockup's order. | `pages/Hub.tsx` |
| `GET /api/hub` | Read-only, every number counted in TypeScript/SQL. Pulled forward from Phase 3 for the Blocked card Archie asked for. | `apps/api/src/hub.ts`, storage `campaignAllocations.heldMatching` / `positiveUnpaid`, `vault.businesses.marketsOf`, nodes `revenueSince` |
| Frozen (Phases 4–7) | Control shows the engine and settings with a "Phase 4, frozen" card and no new controls; Dictation explains what it will do and that voice can never approve or change caps, keys, kill switches or autonomy. | `os/Shell.tsx` |

### "Blocked by you" (Archie's answer 3)

Five rows, always listed, each with the leads it holds (real, non-synthetic, holdout excluded):

| Row | Setting | Leads counted |
|---|---|---|
| Named-person emails: LIA not written | `send-rules.json › lia_ref` | allocations held by `comply:…named_person…` |
| No Article 14 notice page | `send-rules.json › named_person.notice_url` | the same leads (named people need both) |
| Letters off: UK leads with no business email | `send-rules.json › letters.allowed` | allocations held by `route:held` on UK businesses |
| No booking link for positive replies | `send-rules.json › reply.booking_url` | real positive replies with no sale |
| Placeholder price: <offer> £149 (assumed) | `offers.json` fulfilment-ready assumed offer (mirrors `products.json` claim_site) | the same positive replies |

The title and price come from config (a test changes the price and the title follows). "Leads held" in
the header is a distinct union, so a lead held by two rows counts once.

## Tests (new or changed)

- `apps/api/src/hub.test.ts` (9): blockers on an empty database; titles from config; per-row lead
  counts with synthetic excluded and the union counted once; positive replies exclude holdout, dry-run
  and synthetic; `/api/hub` shape on an empty database; bad query → 400; read-only (no write route);
  seeded world (LIA 5, notice 5, letters 2, booking 1, price 1, held 8; researcher acting, enricher
  capped; Sent 7, Positive 1, holdout reply never counted); agent state order.
- `packages/config/src/os.test.ts`: the mockup's exact colours; ink and muted ≥ 4.5:1 on every
  surface; action ≥ 4.5:1 and white on action ≥ 4.5:1; every status ink ≥ 4.5:1 on its own tint and
  on white; sector inks ≥ 4.5:1; type never under 11 px. `tests/os-tokens.test.ts`: generated CSS is
  fresh.
- `tests/os-approvals.test.ts`: the new redirect map; tab of every path; the bottom bar is exactly
  Hub, Agents, CRM, Money, Sources; Missions, Map and Analytics are under Old pages.
- `tests/os-shell.test.ts` (browser, 390 px): every new page has the five tabs, a pill and no sideways
  scroll, seeded and empty; every control ≥ 44 × 44 px; type ≥ 11 px; simulated data off by default;
  live events over SSE and the polling fallback; reduced motion; old routes land on a real page;
  engine controls behind a confirm; Go live disabled (rule 9); decisions only through `/decide`
  (rule 18); manifest colour = the new background.
- `tests/mobile-layout.test.ts`: `/money`, `/sources`, `/control`, `/dictation`, `/more/home` added to
  the no-sideways-scroll sweep; the old cockpit panel tests now open it under Old pages.
- `tests/outbound-cockpit-ui.test.ts`: the old Command head is checked under Old pages.
- Rule 12 (`core-phase4.test.ts`) unchanged: the Hub reads manual revenue through the analytics code.

`pnpm check` (typecheck + lint + every test) was green before the commit that carries this note.

## Screenshots (`docs/screens/ui1-*.png`, list in `ui1-manifest.json`)

At 390 px and 1440 px, deviceScaleFactor 2: Hub, Agents, CRM, Money, Sources, Control, Old pages and
Dictation on the seeded world; the same pages on an empty database (`-empty`); and the Hub with
"Show simulated data" on (`-sample`). Seeded world = the v4 Phase 5 gate world (its rows marked
simulated) plus `apps/api/src/gates/ui-hub-fixtures.ts`. Regenerate with
`npx tsx scripts/screens/ui-phase.ts --phase 1`.

## Differences from the mockup (and why)

1. **Pipeline order** is Mapped, Allocated, Verified, Sent, Replied, Positive, Customer. The mockup has
   Verified before Allocated, but an email is only verified after the lead is allocated.
2. **Reply rate** is hidden until 100 real sends (`missions.json` `hub.reply_rate_min_sends`, assumed).
3. **Held for running calls** (Money today) shows from Phase 3; no reservation total exists yet.
   Runway shows "–" until a top-up is recorded.
4. **Agents, CRM, Money and Sources tabs** show the existing pages (Analytics for Money, the Vault for
   Sources) until Phase 2 rebuilds them from the mockup.
5. **Needs you** cards keep the existing rule: decisions that must be read in full first (email
   drafts, opportunity drafts, print batches, graph plans, claim-site publishes) link to the full queue
   instead of offering a one-tap answer.
6. **Mockup numbers are not used**; every figure comes from `/api/hub`. Lead sources read the 40/30/30
   split from config until each origin has 200 real sends.
7. No Skill reviewer (Phase 7) and no Workflow / Skill / Matrix controls (Phases 4–5, frozen).

## Next (waiting for Archie)

Phase 2: Agents list, Money, CRM (Health, Companies, Ideas read-only with the estimated band RAG),
Decisions panel, Sources. Not started.
