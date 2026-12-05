---
type: build-report
date: 2026-12-02
status: reconciliation, no code. Waiting for Archie
reads: PLAN.md (v4, §0.4, §3, §8, §12); brain/build-reports/v4-phase3-import-plan.md (this session);
  brain/build-reports/v4-phase3-plan.md, v4-phase3.md, v4-phase4-plan.md, integrations-plan.md
  (session on claude/agent-engine-integrations-plan-ubjrgs, read at 1455fa7)
---

# v4 Phase 3: one scope, one owner

## The short answer

- **v4 Phase 3 is already built.** The integrations session built it (`7017a1f`…`7aa4d13`, gate 22/22).
  Its Phase 4 plan is marked "approved to build 2026-12-02", so I read that as you having approved the
  Phase 3 gate in that session.
- **It covers everything `PLAN.md` puts in Phase 3**, and goes somewhat beyond (listed below).
- **My "Phase 3" isn't `PLAN.md` Phase 3.** The first load of the Companies House import is
  **cutover tooling** (`docs/live-cutover.md` Stage 4, "Ingestion"). The sector/place backfill is no
  longer needed for a fresh import.
- **Recommendation:**
  - **Scope:** v4 Phase 3 = the integrations session's build as gated, plus four reconciliation items
    (§5) folded into its Phase 4.
  - **Owner:** the integrations session, for v4 Phases 3–4.
  - **This session** owns the Agent Engine OS track (M1 Command, M2 Mission page) and the
    `prod:first-load` cutover tool. It doesn't build v4 phases.

## 1. What `PLAN.md` defines as Phase 3 (§8)

1. **Contracts and implementations** of `enrich`, `brief`, `verify`, `write_message`, `comply`, `send`
   and `handle_reply`, plus `resolve_entity`, `detect_signal` and `measure` wrapped from existing code.
2. **Batch API and prompt caching** in the Anthropic adapter, for non-urgent roles.
3. **Eval sets** checked in under `evals/`.
4. **Real `EmailSender` and inbound adapters** (the provider chosen in cutover Stage 6), behind dry-run.

**Gate:**
- each node passes its eval in the sandbox;
- per-node cost within 1.5× its estimate on fakes;
- `send` idempotency test;
- deterministic nodes can't reach the model port;
- every non-urgent LLM call goes through the Batch API with prompt caching (request-shape test).

§3 adds: each node is a contract (inputs, outputs, `uses_llm`, expected cost, failure modes, eval set),
and the compiler refuses a node without a contract or eval set.

## 2. Each plan against `PLAN.md` Phase 3

| `PLAN.md` Phase 3 item | Integrations session (built, gated) | This session |
|---|---|---|
| 1. Node contracts and implementations | **Matches:** 11 nodes in `@ae/nodes`, contracts in `packages/contracts/src/nodes.ts`, compiler rule refusing uncatalogued or eval-less nodes. Adds `resolve_adjudicate` as the only model step of `resolve_entity`. | Not in scope |
| 2. Batch API + prompt caching | **Matches:** `BatchModelPort`, a `model_jobs` queue, 1-hour cache, request-shape test, never paid twice per attempt | Not in scope |
| 3. Eval sets in `evals/` | **Matches**, with stated limits: synthetic cases, fake model. Real-model runs are a cutover step, which their Phase 4 makes a hard precondition of the first live send. | Not in scope |
| 4. Real `EmailSender` + inbound, behind dry-run | **Matches:** Smartlead adapters; dry-run never builds the real client | Not in scope |
| Gate checks | **Matches**, all five, inside a 22-check gate | Not in scope |
| **Not in `PLAN.md` Phase 3** | See §3 | `prod:first-load` (cutover Stage 4 tooling); sector/place backfill (dropped for a fresh import) |

## 3. Where the built Phase 3 goes beyond `PLAN.md`

All of these are additions you approved in that session, as its plan records:

- **Smartlead specifics (integrations I3):**
  - a standing one-step campaign per inbox, with tracking off, read back from Smartlead;
  - a queued-lead pull on suppression, and a suppression sync to Smartlead's block list;
  - inbox limits taken as the lower of ours and Smartlead's.
- **A new public route, `POST /webhooks/smartlead`.** It's signed, has a replay window and is
  idempotent.
  - **Flag:** CLAUDE.md (v3) says "Public routes stay exactly as they are". The Stripe webhook is the
    precedent for a signed provider webhook, but this is a new public route. I'd record it as an
    explicit decision if you haven't.
- **The Exa lane rule:** Exa facts are `paid_own_use` and never reach x402. Exa is part of the
  approved integrations plan.
- **A decision-gated production backfill:** `v4_backfill` runs `backfillVault`, which creates business
  rows, external IDs and merged signals. This is the Phase 2 decision of 2026-11-30.
  - It is **not** the sector/place backfill: it doesn't set sector or place (§5, item 2).
- **Safety-layer edits, both tightening:**
  - **tool registry** (`packages/infra/src/tools.ts`): tools that spend money now also run dry while
    external actions are off, and their maximum is reserved on the budget first;
  - **`.github/CODEOWNERS`:** 19 new paths under your review (integrations, Smartlead, `send`,
    `comply`, node types, the batch queue).

  Rule 14 says agents can't change the safety layer on their own. Code-owner review at merge is the
  control, so these two files need your explicit review when that branch merges.
- **Planned, not built:** the Coinbase x402 *buyer*. That's paying other services, not our frozen
  sell-side x402 path. Nothing under x402 changed on that branch.

## 4. What touches Phase 4 (live sending) or frozen Milestone B

### Phase 4: live sending

| Item | Where | Status |
|---|---|---|
| Real Smartlead client, campaign set-up, block-list sync | Built in Phase 3, behind dry-run | Can't act until you turn external actions on (rule 9) |
| `/webhooks/smartlead` receiving live events | Built in Phase 3 | Inert until you create the webhook in Smartlead and the Bypass hostname (their Phase 3 report, "Before Phase 4's live step") |
| Real-model eval run as a hard precondition of the first live send | Their Phase 4 plan, addition 4 | Approved to build |
| Inbox ↔ Smartlead account screen, Postmaster weekly card, hostile replies counted as complaints | Their Phase 4 plan, additions 3 and 5 | Approved to build |
| First 50 real sends at S2's lower bound, each approved (D1) | `PLAN.md` Phase 4 gate | Your deployment, your approval |
| Branch protection with code-owner review before the first real send | Phase 2 decision | Pending: `docs/runbooks/bot-identity.md` (rename → lock production → machine account → protection with bypass off) |

### Frozen Milestone B

`PLAN.md` §0.4: v4 unfreezes only internal x402 (Phase 7) and advisory bandit allocators (Phase 5).
Nothing in either plan touches any Milestone B item:

| Milestone B item | Touched? |
|---|---|
| Golden sets | **No.** Phase 3's eval sets are the node evals `PLAN.md` §3 requires (including `resolve_entity`'s "golden set of 200 pairs"). They test code, train nothing, and their synthetic rows are labelled (rule 10). |
| Earned autonomy | **No.** Phase 4 keeps every draft approved (D1) with an S2 ceiling, as `PLAN.md`'s Phase 4 gate names. The per-node autonomy ladder is Phase 5. |
| Opportunity cards | **No.** Opportunity #1's config is signed by one decision card (`PLAN.md` Phase 4) on the existing decisions path (rule 18). |
| Brain PRs | **No.** |
| The loop / spawn rules | **No.** That's Phase 7. |

The frozen revenue paths (monitoring alerts, human report, Agent House, M&A briefs) are untouched by
both.

## 5. Overlaps between the two branches, and how to settle them

A trial merge of PR #4 (this session) with the integrations branch, done locally on 2026-12-02 and not
pushed, gives **9 conflicts, all additive**:
- `apps/api/src/app.test.ts` (migration counts per database);
- `docs/decisions.md`, `docs/known-biases.md`;
- `package.json` scripts;
- the index files of `contracts` and `infra`;
- the storage interface and class (`storage.ts`, `sql-storage.ts`);
- the storage test suite's time limits.

**No migration numbers clash:** core `0035`/`0036` there; facts `0006` and telemetry `0005` here.
Rule: whichever merges second resolves.

Four things need settling beyond the textual merge:

1. **The live feed doesn't see core nodes yet.**
   - `agent_actions` (M0) is written for role and function nodes in the graph runtime.
   - In their Phase 4, core nodes run as `subgraph` nodes through an injected `nodeRunner`, so
     opportunity #1's nodes would write nothing. The pill, ticker and mission step counts would stay
     empty for exactly the missions they're for.
   - `mission-steps.json` also maps only playbook graphs (`pb-*`), not core node ids.
   - **Fix:** in their Phase 4:
     - call `recordAgentAction` at node start and end inside `nodeRunner`, with reasons from each
       node's structured output;
     - add the core node ids (`detect_signal` → find, `enrich`/`brief` → read, `write_message`/
       `verify`/`comply`/`send` → contact, `handle_reply` → reply) to `mission-steps.json`;
     - add one test: a compiled opportunity #1 run writes start and end rows for each node.
2. **The vault backfill doesn't set sector and place.**
   - After a fresh import nothing is missing (ingest classifies), so the dropped sector/place backfill
     stays dropped.
   - **For safety:** `v4_backfill` should also call `backfillSectorPlace` after `backfillVault`. It's
     idempotent and finds 0 to do after a fresh import, so any business row it creates is never left
     without a sector. That's one line in their job, with a test.
3. **Merge order:**
   1. PR #4 first (you're merging it now).
   2. Then the integrations branch merges `main`, resolves the 9 conflicts, and re-runs its gate and
      `pnpm check`.
   3. Then your review of the two safety-layer files.
   4. Hold that branch's deploy until `prod:first-load` is verified (import plan, last section).
4. **Duplicate fixes:** both sessions raised the storage suite's time limits (60 s here, 120 s there).
   Keep 120 s on merge; the real fix is `docs/backlog.md` item 1.

## 6. Recommendation

- **One Phase 3 scope:** the integrations session's built Phase 3, gate 22/22, as you've approved it.
  Fold §5 items 1 and 2 into its Phase 4. Record the new public webhook route as an explicit decision.
  - Nothing new is built under the name "Phase 3".
- **One owner for v4 Phases 3 and 4:** the integrations session. It holds the context of the nodes, the
  `nodeRunner` and Smartlead, and has Phase 4 approved and under way. Two sessions building v4 phases
  in parallel would keep producing the conflicts in §5.
- **This session:**
  - builds `prod:first-load` and its gate, including the throwaway remote D1 rehearsal;
  - then, on your go-ahead, M1 (Command) and M2 (Mission page) on the missions plan. They read v4
    opportunities through the mission read model, and need §5 item 1 to show live core-node activity.
- **Coordination:** whichever session merges second does the merge work (§5 item 3). Neither edits
  the other's packages without saying so in its plan.

## What I need from you

1. Agree the owner split, or pick another.
2. Say whether §5 items 1 and 2 go into the integrations session's Phase 4 (my recommendation), or
   whether this session does them after that branch merges.
3. Confirm the Smartlead webhook as a deliberate exception to "public routes stay as they are".
