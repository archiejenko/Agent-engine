---
type: build-report
date: 2026-11-30
status: Agent Engine OS M0 (Foundations) built and gated (synthetic data, dry-run); waiting for Archie
plan: brain/build-reports/os-missions-plan.md
gate: docs/gates/os-m0.md
---

# Agent Engine OS M0: foundations

**Gate: every criterion passed** on synthetic data. Two are **live pending** because only your
deployment can show them: the home-screen install on your iPhone, and the sector/place backfill on
production. Everything is dry-run. **Nothing was sent, charged or deployed.**

## What you'll see

- **A navy, phone-first shell.**
  - **Top:** "Agent Engine" and the engine pill. The pill says "Dry run, 1 agent working", "Live, 6
    agents working", "Paused" or "Something's broken", and its dot pulses only while an agent is
    actually acting.
  - **Bottom bar:** Command, Missions, Map, Agents.
- **Tap the pill** for the engine sheet:
  - **Dry run, Pause queue, Stop everything:** each asks first, and nothing happens if you cancel.
  - **Go live:** greyed out, with the reason (dry run is enforced in this build; going live is a
    recorded decision at v4 Phase 4's first real send).
  - **Health**, and a **Show simulated data** switch (off by default).
  - **More:** every old page, unchanged.
- **Command** still shows the old cockpit inside the new shell. M1 replaces it with the real Command
  screen.
- **Missions, Map, Agents** are placeholders that say what's coming and link to where that content
  lives today. Each has an action button with its cost (£0: it opens a page).
- **Every old link still works:** it redirects once to its page under More.
- **Before and after screenshots** (390 px) are in `docs/screens/os-m0/`.

## What's underneath

| Piece | Where | Tested by |
|---|---|---|
| Design tokens (your colours, type, radii, motion) → CSS + TS | `packages/config/src/tokens.json`, `pnpm gen:tokens` | contrast, status cues, 11 px floor, freshness |
| Fonts: Bricolage Grotesque + Instrument Sans, self-hosted | `@fontsource/*` 5.3.0 | build output |
| Sector + place on every company (set at ingest; backfill script) | facts migration `0006`; `pnpm backfill:sector-place` | 100% sector on a 1,814-company synthetic world; stop/resume; second run does nothing |
| Companies House SIC list (731 codes) + your six sectors | `ch-sic-codes.json`, `sic-sectors.json → mission_sectors` | all 9 codes on the list, with descriptions in the gate |
| The mission read model (v4 opportunities + running experiments) | `packages/infra/src/missions.ts` | a hand-worked fixture: spend £12.50, budget £100, day 8, read 3, email 2, "needs you" |
| The live feed: what each agent did and why | telemetry migration `0005` (`agent_actions`); written at node start and end | a real `sme_outreach` run writes a start and an end for every step, 2–3 short reasons each, no duplicates |
| Live in the browser: server-sent events, 30 s polling fallback | `/api/live`, `/api/live/recent`, `useLive` | an event arrives over SSE; with SSE blocked, polling delivers within 30 s |
| Old panel → new home | `apps/dashboard/src/os/routes.ts` | every old route renders; `/controls` opens the engine sheet |
| Home-screen app | `manifest.webmanifest`, icons, iOS tags | served and valid; install on your iPhone is live pending |

## Where I changed the plan, and why

> **Superseded 2026-12-01:** sector and place now live on v4 `businesses` (every country), with versioned SIC 2007 / NAICS 2022 codes and UK or US places. See `brain/build-reports/os-country-aware-plan.md` and `docs/gates/os-m0b.md`.

1. **Go live is a disabled button, not a decision.** The plan had it raise a decision that can't be
   approved while dry run is enforced. A card you can never approve would only clutter Needs you.
   When v4 Phase 4's live step comes, it becomes a real decision.
2. **Sector and place are stored on `entities` only.** v4's `businesses` rows are derived from
   `entities` by id, so two copies could drift.
3. **Step counts come from the live feed.** A step's count is the number of distinct companies an
   agent finished that step for on the mission. It's one definition for every step, written by the
   nodes themselves. M2 can add table-based counts beside it if you want both.
4. **A mission's result is real revenue only.** With none, it says "none" rather than showing a £0
   "estimate".
5. **Places outside Greater Manchester aren't named yet.** Every company in the database is in GM, so
   only the ten boroughs are in `places.json`. Counties are added from the ONS lookup when the universe
   grows. Until then, an unknown place shows "Place unknown" and is never guessed.

## Known biases added

- **Cafes include unlicensed restaurants.** That's the Companies House code (56102).
- **One sector per company, from its first matching SIC code.**
- **Place is the registered office's borough**, the same root as bias #1.

All three are in `docs/known-biases.md` (#10–#12).

## What I need from you

- **Approve or reject the M0 gate.**
- **On your iPhone, after the next deploy:**
  1. Open the dashboard in Safari.
  2. Share → Add to Home Screen.
  3. Check it opens full-screen with the navy icon.

  This is the one thing I can't test from here.
