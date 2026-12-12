# Outbound Phase 8 step 0: bias #50 fix and real clients wired (no spend)

Archie's decisions of 2026-12-07 (after accepting the Phase 7 follow-up):
1. confirm the 0.9 threshold;
2. fix known bias #50 before any Phase 8 spend;
3. Phase 8 step 0: wire the real clients behind the kill switches, then run the full protocol;
4. prepare the preflight card and stop.

Checks: `pnpm gate:outbound --phase 8-step0` → `docs/gates/outbound-phase-8-step0-checks.md`.
Fakes and a fetch spy only: **£0 external spend, no live call**. The preflight card is
`docs/gates/outbound-phase-8-preflight.md`.

## 1. Threshold confirmed

`us.named_contact` → `min_provider_confidence` stays **0.9** (us@4). `docs/decisions.md` now says
"confirmed". Known bias #52 stays open: confirmed, but still not measured.

## 2. Bias #50 fixed: US named lookup on the business's own domain

- **New tool `people_search`** (`treg.people.search`, server `treg_people`).
  - Arguments: company domain + title only. Free-mail and social domains are refused before the network.
  - Fixed by config: `limit` 3 and `country` US; strict filters on (rows naming another company are
    removed); waterfall off (one provider per call).
  - Cap: **£0.04 per call**, the existing `contacts_find` cap, sent as `X-Treg-Route-Max-Cost`.
  - Needs the business's `contacts_find` allocation (the hard gate).
- **Parser `treg_people_search`.** Keeps only each row's name, title and employer domain. Listed emails,
  phones, LinkedIn URLs, locations and `raw` are dropped.
- **`contacts_find`, US only.** Runs when the business has a business-controlled domain (its website, or
  the domain of the address its own listing shows; never free-mail or a social site):
  1. search the campaign's **primary** title;
  2. search the **backup** title only when the primary finds nobody;
  3. look up the first listed person at that same domain with `people_email_find`.

  At most two searches and one finder call per business. A business already holding a finder contact is
  never searched again. The address is sendable only under D12.
- **Titles.** `PlanCampaign.title_targets` is set on US campaigns from `origins.json`; without it, the
  config default for the size band (Owner, then Managing Director).
- **End to end.** Bayshore Plumbing (Tampa) publishes `office@bayshoreplumbing.com`. Its owner is found by
  title, verified (0.95, mailbox checked, NeverBounce valid) and dry-run sent under us@4. Joe's (Gmail
  only) gets no search. Every hand count was updated: US mission 2/2/2/2; Tracks allocated 5, sendable 4.

## 3. Phase 8 step 0: real clients in the Worker

- `apps/api/src/outbound-clients.ts` builds:
  - one `RoutingRestClient` (treg Maps, treg people, NeverBounce);
  - a Gemini factory;
  - the real page fetcher.

  `runtime-worker.ts` passes them to the agent service and the job runtime. Building them makes no call
  and reads no key.
- treg and NeverBounce are reached only through the tool registry, with every gate unchanged. Keys are
  injected there on live calls only.
- **New gate:** the `origins` job now checks the kill switches (global, `icp_research`, `list_build`)
  **before** it builds the Gemini client. Until now research had no switch of its own because there was no
  real client. The Gemini key is read only when the client is built.
- **Test (fetch spied):** with all three keys saved and the kill switches on, there are **zero** calls:
  - `contacts_find` (2 dry-run searches);
  - `verify_email` (dry run);
  - the `map_cells`, `enrich_queue` and `origins` jobs.

  The pinned-schema check doesn't fetch treg's catalog either. A control with the switch off shows the
  same lookup does reach the spy, with the key in its header and the £0.04 cap sent.

## Older tests changed (and why)

- `research-routes.test.ts` turns the global kill switch off in its setup. Research now sits behind the
  kill switch, and those tests are about the research flow (on a fake Gemini).
- `hard-gate.test.ts` lists `people_search` among the allocation-gated tools. It is refused live like the
  others.
- `integrations-outbound.test.ts` lists `people_search` among the paid tools. It has a max cost and a
  provider cap like the others.
- `outbound-e2e.test.ts` gains Bayshore Plumbing and step 5d, and its hand counts went up by one US
  business. `sendDry` now passes a named contact's provenance as the opportunity host does.

## Protocol

- `pnpm check` green: 183 files, 1,553 tests. Gate 8-step0: 7/7. Gate 7 re-run (its E2E test names changed): 13/13. CI green on `ece08da`: https://github.com/archiejenko/Agent-engine/actions/runs/47927497469 No migration in this step, so `rehearse:prod` and placement are
  unchanged.
- Gate: see the checks file.
- E2E on fakes: passed.
- UI: no screen changed.
- Cost: £0.
- New known biases: #53 (directories list only some owners) and #54 (up to £0.12 per US business).
  #50 is resolved.

## Found for Phase 8 (on the preflight card)

Production holds **no Companies House companies** and **no outbound tables** yet (read-only checks,
2026-12-07). Mapping before the universe is loaded would map the US first and match no UK row.
