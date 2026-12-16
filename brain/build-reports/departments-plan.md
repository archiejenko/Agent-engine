---
type: build-report
date: 2026-12-14
status: plan approved; decisions A-J taken; step 1 approved (2026-12-15); step 2 built on claude/departments-step2, waiting for Archie
branch: claude/gifted-gauss-hakgez
---

# Departments plan: audit + build order (no code until Archie approves)

## Context

Archie wants Agent Engine organised as **departments**. A department is one agent with its own spec,
memory, model, schedules and trust level. v1 has one department, `outbound`. Every trigger becomes a
ticket in a per-department inbox. Rejections become lessons, so output improves through feedback.

**Short answer from the audit:** about 60% of what the prompt asks for already exists. The core build
(Phases 1–5, finished 2026-12-13) and the outbound overhaul added tickets, Telegram approvals, the
watcher, the spend gateway, keys, Smartlead webhooks, the reply agent and the model port. **No
vendor-managed agent runtime is used** (no Agents SDK, no Claude Agent SDK), and that stays true.

The real gaps are:
- the department spec;
- a per-department inbox Durable Object;
- agent timers;
- the memory store and the lesson loop;
- one proceed/block/defer policy function;
- per-provider stats.

Everything else is either built already, or it's feature creep (§3).

**Conflict with the current freeze.** `docs/progress.md` (2026-12-13) says "No new features; next is
Archie's go-live", and CLAUDE.md says new phases are paused. This plan needs decision A before any code.

---

## 1. Audit: what exists, what's missing, what conflicts

Legend: ✅ built · 🟡 partly · ❌ missing · ⚠ conflicts with an approved rule.

### 0. Department spec
| Asked | Today | Gap |
|---|---|---|
| `departments/<name>/spec.md`, 9 sections | ❌ Nothing. The nearest thing is `packages/config/src/agents.json`: 7 named agents (researcher, market_mapper, list_builder, enricher, campaign_manager, watcher, fixer), each with playbooks, a model and a daily cap | New spec file, plus a `department` field on each agent |
| Model and provider per department | `models.json` maps **roles** to models; agents.json has a model per agent | Department-level default that roles can override |
| Autonomy level | ⚠ **Two ladders exist already**: playbook L0–L3 (`tasks.autonomy`) and per-node rungs R0/D1/S2/V3 per opportunity (`node_autonomy`, core 0039) | Don't add a third. The department level becomes a **ceiling** over node rungs (decision E) |
| Spend limits | ✅ Agent daily caps, plus playbook S-tiers, ticket, system and global caps, all in `packages/infra/src/spend-gateway.ts` | Add one department scope |

### 1. Inbox
| Asked | Today | Gap |
|---|---|---|
| Triggers write a ticket; the handler returns 200 at once | 🟡 The Smartlead webhook signs, dedupes into `webhook_events` (PK provider+event_id) and returns. Telegram dedupes on `telegram_updates.update_id`. The 5-min cron enqueues 13 jobs onto Queue `ae-jobs`, which has a DLQ | No single `events` table with a department |
| Dedupe on source ids | ✅ per source (above) | Unify in `events` with UNIQUE(source, source_id) |
| One DO per department, as a single worker | ❌ The DOs today are ChangeFeed, BudgetObject and RunState (one per run). Queue consumers may run jobs in parallel; idempotency keys stop duplicates | New `DepartmentInbox` DO |
| Batching; mid-run policy; retry on restart | 🟡 The `replies` cron job sweeps every unclassified reply each tick (batching in effect, and a fallback) | DO batching; only `queue` implemented (decision I) |
| "Tickets" | ⚠ `tickets` already means Archie-level work items (idea, campaign, task, incident, fix; core 0048). An inbound event isn't one of those | Name the new table **`events`**. An event links to a ticket where one applies |

### 2. Timers
| Asked | Today | Gap |
|---|---|---|
| Follow-ups and schedules table | 🟡 `followups` (core 0006/0029) holds email-sequence follow-ups for the legacy sme_outreach path, with no department. Schedules are hard-coded in `scheduledJobs()` (`apps/agent-runner/src/jobs.ts`) | New `timers` table. Leave the legacy `followups` alone |
| Cron every minute | The cron runs every 5 min (`wrangler.jsonc`) | Follow-ups are days apart, so reuse the 5-min cron (decision H) |
| `set_followup(task_id, due_at, reason)` | ❌ | A tool in the registry (internal, not external) |

### 3. Orchestration: session log and provider adapter
| Asked | Today | Gap |
|---|---|---|
| Durable step log and resume | ✅ Cloudflare Workflows (`ae-engine`, `ae-graph`), `workflow_steps` replay, the `RunState` DO per run (R2 blobs), and `external_effects` recorded **before** every external call (rule 17). The one interpreter is `packages/graph/src/interpreter.ts`, with approval nodes that wait | No log of **department runs** (event → steps → outcome). Model prompts and responses aren't kept per step (only cost rows) |
| Disposable sandboxes | N/A. Containers are banned (CLAUDE.md §2); nothing runs in a sandbox | None |
| Provider adapter | ✅ `ModelClient` port (`packages/ports/src/model.ts`) with Anthropic and Gemini real clients and batch clients. It returns structured output, not tool calls | ⚠ Tool-call normalisation is only needed if agents run free tool-calling loops. Today models return typed JSON and **code** acts (decision C) |

### 4. Memory
| Asked | Today | Gap |
|---|---|---|
| Versioned markdown, rollback | 🟡 The Vault: `brain/` in git plus `note_versions` (core 0016), with every edit stored as a new version and provenance (rule 21, `packages/infra/src/vault.ts`). R2 bucket `FILES` exists | ❌ No `memory/<dept>/` namespace, no facts/logbook/lessons, no loader |
| Lessons from feedback | 🟡 `playbook_examples` (Archie's edits stored as examples) and `decision_log` (reject/edit reasons, read by the planner). `decide()` already takes a `comment` | ❌ No lesson file, no "why" or "principle", no topic index |
| Read-only memory when processing untrusted content | ✅ Untrusted content is already flagged (`untrusted` on effects and tool results) | Enforce read-only in the memory writer |
| `memory/company/sources.md` | 🟡 The v4 source registry (`packages/config/src/sources.json` plus the DB) is already the authority | ⚠ A markdown copy would drift. Generate it from the registry in step 7 |

### 5. Permissions
| Asked | Today | Gap |
|---|---|---|
| proceed / block / defer on every tool call | 🟡 `ToolRegistry.call` (`packages/infra/src/tools.ts`) blocks: role, lane, allocation gate, kill switches, dry run, rate, caps. Deferral exists as **decisions** plus graph approval nodes, but isn't a policy result | One pure `actionPolicy()` in `packages/guardrails`, called by the registry |
| Always gated: publish outside campaigns, spend over threshold | ✅ The allocation hard gate, the first-50-sends approval, `top_up_or_pause`, and the Telegram T1 limits (£50, 100 contacts, £100 rolling) | Express these as policy rows |
| Credential proxy Worker | ✅ in effect. `packages/infra/src/keys.ts` injects keys **inside the registry on live calls only** and scrubs them from results, errors and logs. Models never make HTTP calls, and Secrets Store bindings are in place | ⚠ A second Worker adds a deploy and attack surface for no gain. **Don't build** (decision G) |
| Coinbase agentic wallet caps | ❌ No wallet code (x402 only *receives*) | Not needed by build steps 1–6. A policy row blocks `wallet_spend` always (decision G) |
| Daily model cap per department | 🟡 per agent | Department scope (above) |
| Cheap model screens risky actions | ❌ | ⚠ CLAUDE.md v4: "comply" is deterministic and never calls a model. Skip, or advisory only (decision G) |

### 6. Telegram
| Asked | Today | Gap |
|---|---|---|
| Approval cards, inline buttons, callbacks | ✅ `packages/infra/src/telegram/*`: single-use codes, a policy per option (`telegram.json`), quiet hours, an 08:00 digest, Ask via force-reply, commands | ❌ **Reject with reason** (the reason isn't captured as a lesson) |
| Forum supergroup, topic per department, thread per ticket | ❌ Private chat, with chat ID **and** user ID checked | ⚠ A group widens who can tap buttons. Telegram topics are the threads, so there's no "thread inside a topic". Defer until department #2 (decision F) |
| Outbox and dispatcher with pacing and retries | ✅ Telegram: `telegram_messages` (once per kind+ref) plus `notify.ts` (rate, retries, 429 handling). Email: Smartlead adapter plus `external_effects`, and the legacy `outbox` table | Nothing new. Don't build a generic outbox |
| Quiet by default, configurable volume | ✅ approvals, urgent alerts and one digest | — |

### 7. Analytics
| Asked | Today | Gap |
|---|---|---|
| Tokens and cost per run; rollups per task, department and graph | ✅ `cost_events` with ticket, agent, provider, graph_id and node_id. The Analytics page shows spend by agent, provider and ticket | Department rollup (agents → department) |
| Fixed overhead vs work | ❌ | Count system, tools and memory tokens at build time; store them on the cost row |
| Per provider: P50/P90 latency, error rate, cache hit rate | 🟡 Cache tokens are in `usage`. No latency, no failed-call rows | Add `latency_ms` and `ok` to cost events, plus SQL views |
| Approval rate per department over time | 🟡 Decisions are recorded with chosen_option | SQL view |
| Flush to memory before compaction | N/A. There are no long sessions: each run is short and stateless | — |

### Build steps 5–8
- **Step 5:** ✅ Exa (MCP, `integrations.json`), `icp_research@1`, `list_build@1`, the CRM on business_id, variants and arms (cap 6), and the bandit are all built. ❌ The judge panel is new. ⚠ CLAUDE.md rule 4 says scores and rankings are computed in code, never by a model (decision D). Reply and bounce rates are already computed in SQL, and only writing them into lessons is new. ⚠ Rule 12 says Archie's approve/reject decisions never feed **targeting**, so lessons may shape copy only.
- **Steps 7–8:** not built. They get their own plan when we reach them (§2, step 7).

---

## 2. Implementation plan (build order; each step ends at a gate and stops for Archie)

All dry-run, on branch `claude/gifted-gauss-hakgez`. Each step's gate runs `pnpm gate:dept --step N` →
`docs/gates/dept-stepN.md`. `pnpm check` is green before every commit. Migrations continue from core
`0054`.

**Step 1 follow-ups (Archie, 2026-12-15):**
- Before step 4 the inbox only records. The real handlers can touch nothing but `events` and `dept_runs`
  (tested).
- Set-aside events (failed on every attempt) send no message of their own. They don't create a dead
  letter, which would page, open a card and raise an incident. The 08:00 Telegram digest lists them: count,
  event ids and the last error.

### Step 1: inbox and timers (3 PRs)

**PR 1: department spec loader (front matter only; the prose comes in step 3)**
- Add `departments/outbound/spec.md`. Its YAML front matter, Zod-validated in
  `packages/config/src/departments.ts`, covers:
  - `department`, `version`, `agents[]`;
  - `model: {provider, model}`, plus optional per-role overrides;
  - `autonomy_level` (0–3);
  - `spend: {daily_spend_gbp, approval_threshold_gbp}`;
  - `inbox: {batch_window_s, max_batch, mid_run: queue}`;
  - `schedules[]`.
- `agents.json` gains `department`. A test checks that every non-system agent belongs to exactly one
  department.
- The note's content hash is recorded on every run, like framework notes.
- CODEOWNERS covers `departments/`, and agents can't write it (rule 14).

**PR 2: events table and the `DepartmentInbox` DO**
```sql
-- core 0054_department_events.sql
CREATE TABLE events (
  event_id TEXT PRIMARY KEY, department TEXT NOT NULL,
  source TEXT NOT NULL,          -- smartlead | telegram | timer | exa | cron
  source_id TEXT NOT NULL,       -- Smartlead message id, Telegram update_id, timer_id:due_at …
  kind TEXT NOT NULL, payload TEXT NOT NULL DEFAULT '{}', untrusted INTEGER NOT NULL,
  ticket_id TEXT, status TEXT NOT NULL CHECK (status IN ('pending','claimed','done','deferred','failed')),
  run_id TEXT, attempts INTEGER NOT NULL DEFAULT 0, received_at TEXT NOT NULL, updated_at TEXT NOT NULL,
  synthetic INTEGER NOT NULL DEFAULT 0,
  UNIQUE (source, source_id));
CREATE INDEX events_pending ON events (department, status, received_at);
CREATE TABLE dept_runs (            -- the minimal session log, extended in step 6 (not rebuilt)
  run_id TEXT PRIMARY KEY, department TEXT NOT NULL, event_ids TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('running','sent','nothing_sent','deferred','failed')),
  spec_hash TEXT NOT NULL, started_at TEXT NOT NULL, ended_at TEXT, error TEXT);
CREATE TABLE dept_run_steps (
  run_id TEXT NOT NULL, seq INTEGER NOT NULL, kind TEXT NOT NULL,  -- event|memory_load|model|tool|policy|result
  ref TEXT, body TEXT NOT NULL DEFAULT '{}', at TEXT NOT NULL, PRIMARY KEY (run_id, seq));
```
- `packages/infra/src/events.ts` provides:
  - `recordEvent()`, an INSERT OR IGNORE written in the **same batch** as today's webhook bookkeeping;
  - `claimBatch()`;
  - `finishRun()`.
- The Smartlead reply and Telegram callback handlers call `recordEvent`, then `inbox.wake()` (fire and
  forget, via `ctx.waitUntil`).
- `DepartmentInbox` DO in `apps/api/src/runtime-worker.ts`, one per department by name. Its `wake()`
  and alarm do this:
  - if a run is already in flight, nothing (mid-run policy `queue`);
  - otherwise wait `batch_window_s`, claim up to `max_batch` pending events, and run the department
    handler;
  - write `dept_runs` and its steps;
  - on an exception, mark the events pending again with attempts+1, and fail them after 3 attempts
    (that raises a dead-letter decision through the existing path).
- The alarm re-reads pending events, which covers restarts. The existing `replies` cron sweep stays as
  the fallback.
- Bind it in `wrangler.jsonc` (`DEPT_INBOX`, migration tag v4).
- Only the triggers step 4 needs move onto the inbox. The other 12 cron jobs stay as they are (moving
  them is creep).

**PR 3: timers and `set_followup`**
```sql
-- core 0055_timers.sql
CREATE TABLE timers (
  timer_id TEXT PRIMARY KEY, department TEXT NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('followup','schedule')),
  ticket_id TEXT, task_id TEXT, reason TEXT NOT NULL,
  due_at TEXT NOT NULL,
  recurrence TEXT,   -- schedule only: {"every":"day","at":"08:00","tz":"Europe/London"} | {"every_minutes":N}
  status TEXT NOT NULL CHECK (status IN ('pending','done','cancelled')),
  created_by TEXT NOT NULL, created_at TEXT NOT NULL, updated_at TEXT NOT NULL);
CREATE INDEX timers_due ON timers (status, due_at);
```
- On the existing 5-min cron, `timers_tick` does this for each due timer, in one batch:
  - writes the event, with `source_id = timer_id:due_at` so it's idempotent;
  - marks a follow-up done, or advances a schedule's `due_at` (computed with the existing
    `packages/config/src/london.ts`);
  - wakes the inbox.
- Timers never start runs.
- Schedules are seeded from the spec's `schedules[]`.
- `set_followup(task_id, due_at, reason)` is registered in the tool registry as internal. Code
  validates `due_at` (within 90 days, in the future) and caps open follow-ups per ticket (config).

**Gate 1:**
- duplicate source ids give one event;
- 5 quick events give 1 run;
- two wakes at once give one run;
- a run killed mid-way has its events retried on the next alarm;
- a due timer gives exactly one event across two ticks;
- a schedule advances correctly across BST.

### Step 2: permissions and spend caps (1 PR)

**PR 4: `actionPolicy()` and the department cap**
- `packages/guardrails/src/action-policy.ts`, a pure function:
  `actionPolicy({department_level, action, amount_gbp, in_approved_campaign}) → {verdict: 'proceed'|'block'|'defer', rule}`.
- Action types are `read_internal | write_internal | draft | send_reply_in_campaign |
  send_campaign_email | publish_external | spend | wallet_spend`. Each tool declares its type in its
  registration (`ToolRegistration` in `@ae/contracts`), and an untyped tool counts as
  `publish_external` (fail closed).
- `packages/config/src/autonomy-levels.json` sets the unlocks:

  | Level | What proceeds |
  |---|---|
  | 0 | internal reads and writes and drafts; every external action defers |
  | 1 | adds `send_reply_in_campaign` |
  | 2 | adds `send_campaign_email` within allocation |
  | 3 | reserved; still needs a recorded approval (rule 14) |

- Some rows hold regardless of level:
  - `publish_external` outside an approved campaign always defers;
  - `spend` over `approval_threshold_gbp` always defers;
  - `wallet_spend` is always blocked.
- `ToolRegistry.call` calls the policy **before** the existing checks:
  - `block` throws the existing `ToolBlockedError`;
  - `defer` throws a new `ToolDeferredError {decision_request}`, which the run turns into a decision and
    the `deferred` end state.
- The existing checks (allocation gate, kill switches, dry run, caps) stay and still apply after
  `proceed`.
- The effective node rung is `min(node_autonomy rung, department ceiling)`, mapped 0→D1, 1→D1, 2→S2,
  3→V3 (2026-12-15: was 0→R0; level 0 defers sends for Archie's approval, it doesn't forbid them; an
  approved send goes out once). Nothing about the node ladder is removed.
- Raising a level means editing the spec (CODEOWNERS). A test proves no tool and no agent path can
  write it.
- The spend gateway gains a `department` scope (`daily_spend_gbp`), checked with the agent and global
  caps.
- No proxy Worker, no wallet code and no model screen (decision G).

**Gate 2:**
- a policy table test covers every action at every level;
- an untyped tool defers;
- a deferred call has zero external effects;
- the department cap refuses before the call;
- the architecture test still passes (only keys.ts reveals keys).

### Step 3: outbound spec and memory (2 PRs)

**PR 5: memory store** (store choice: decision B; the recommendation is the Vault)
- `packages/infra/src/memory.ts` on top of `note_versions`. Every write is a new version with
  provenance (rule 21), rollback picks an earlier version, and the dashboard Vault already shows it.
- Paths:
  ```
  memory/<dept>/instructions.md   index.md   reported.md          (facts: always loaded)
  memory/<dept>/log/<YYYY-MM>.md   progress/<task_id>.md          (logbook: loaded by task id)
  memory/<dept>/lessons/<slug>.md                                  (lessons: loaded by topic)
  memory/company/…                                                 (shared, read by all)
  ```
- `index.md` front matter lists lessons as `{slug, topics[]}`.
- `loadContext(dept, {task_id, topics})` loads the facts, the progress file for the task, and the
  lessons whose topics intersect (exact tag match, deterministic). It cuts off at
  `memory.max_context_tokens` (config) and records what it loaded as a `memory_load` run step.
- Writers are `appendLog`, `writeProgress`, `addLesson` and `markReported`. All of them refuse when the
  run is untrusted (`events.untrusted = 1` or untrusted tool output in the run). The test covers that.
- Rule: no lead data in memory. Writers refuse email addresses and phone numbers (a regex check) and
  store `business_id` pointers only.
- **Vectorize trigger (flag):**
  - when the lessons index passes ~150 entries;
  - or when topic matching misses relevant lessons in the step 4 eval more than 10% of the time;
  - or when memory loads regularly hit the token cap.

  Not before.

**PR 6: outbound spec prose**
- The nine sections of `departments/outbound/spec.md`, drafted from PLAN-outbound.md and the existing
  rules.
- **Archie edits and signs it.** The spec hash goes on every run.

**Gate 3:**
- untrusted runs can't write;
- rollback restores an earlier version;
- the topic loader loads only matching lessons;
- the PII refusal works;
- the spec parses and an invalid spec is refused.

### Step 4: one end-to-end loop (2 PRs)

**Requirement (Archie, 2026-12-16): a deferred call becomes a card Archie can answer, never a silent
refusal.** Every `ToolDeferredError`, in a department run or any other caller of the tool registry, opens
one `tool_send` / `tool_call` decision (`openDeferredDecision`) and ends the run or step `deferred`.
Approving it lets exactly that call go ahead once; rejecting it (with or without a reason) records the
answer. Gate test: every caller that can receive a deferral is listed, and each one opens a card (a test
fails if any path swallows the error or turns it into a plain failure).

**Done already in step 3 (not rebuilt here):** "No, here's why" on Telegram, the lesson file, the index,
the distilling pass, and reply-draft cards tagged `reply:<triage>`. Step 4 adds the reply class to the
`reply_received` event's `payload.topics`, so the next reply run of that kind loads the lesson.

**PR 7: the department handler and the reply loop**
- `packages/infra/src/departments/outbound.ts` handles the `reply_received` event. It reuses
  `classifyReplies`, `answer_reply@1` and the decision card path in `packages/nodes/src/reply-agent.ts`.
  New:
  1. `loadContext(outbound, {topics: [reply class, offer]})` before the draft. Instructions and lessons
     are placed in the **cacheable system prompt**; the reply itself stays in `untrusted`.
  2. The send tool goes through `actionPolicy`. At level 0 it defers, and the draft card is opened as
     today.
  3. The run ends `deferred`. The inbox moves on to other events.
- When the decision is answered (a dashboard or Telegram callback becomes an event, then a new run):
  - **approve:** send through the existing Smartlead reply path (`external_effects`, once only), then
    `appendLog`, then `set_followup(task, +N days from config, "no answer to reply")`, ending `sent`;
  - **reject:** end `nothing_sent`.
- **Reject with reason:**
  1. A new option `reject_reason` sends a force-reply prompt, reusing the force-reply pattern in
     `telegram/ask.ts`.
  2. Archie's text reaches `decide(…, {comment})`.
  3. `addLesson` writes `{what happened, Archie's words verbatim, why, principle, topics}`. "Why" and
     "principle" come from one capped cheap-model call, labelled as agent-written with provenance.
     Archie's words are never paraphrased in place.
  4. `index.md` is updated.
- `telegram.json` policy: `reject_reason: "no"` (it spends and sends nothing).
- Lessons shape **reply copy only**. A test proves targeting nodes never load lessons (rule 12).

**PR 7 also: the department outbox, so one logical send goes out once (Archie, 2026-12-15).**
Until step 6, a run that dies is picked up again after 15 minutes and starts over. It may redraft, so
the message text and its task can differ. Today's effect key (`effectKeyFor` = task + tool + a hash of
the arguments, `packages/infra/src/tools.ts`) would then differ too. So the outbox keys on the
**logical** send instead:
```sql
-- core 0056_dept_outbox.sql
CREATE TABLE dept_outbox (
  outbox_key TEXT PRIMARY KEY,     -- <department>:<origin source>:<origin source_id>:<action>
                                   -- e.g. outbound:smartlead:msg_123:send_reply
  department TEXT NOT NULL,
  origin_event_id TEXT NOT NULL,   -- the event the send answers (the reply), NOT the approval callback
  action TEXT NOT NULL CHECK (action IN ('send_reply')),   -- grows by migration, one action at a time
  run_id TEXT NOT NULL, decision_id TEXT,
  status TEXT NOT NULL CHECK (status IN ('queued','sending','sent','dry_run','failed','unknown')),
  created_at TEXT NOT NULL, updated_at TEXT NOT NULL, sent_at TEXT);
```
- A send first does INSERT OR IGNORE of its row. If the row already existed, nothing goes out, whatever its
  status: `sent`/`dry_run` (done before), `sending`/`unknown` (a crash mid-send: held for Archie and listed
  in the digest, rule 17), `failed` (a new attempt needs Archie's retry).
- The registry call uses `outbox_key` as its effect key: `ToolContext.effect_key` overrides the hash. That's
  a small change to `tools.ts` (CODEOWNERS), so rule 17's record-before-call still holds.
- Tests:
  - running the same reply event twice gives exactly one `dept_outbox` row and one provider call;
  - a re-run after a crash between "sending" and "sent", with a different draft text, also gives exactly one;
  - a replayed approval callback gives exactly one.

**PR 8: the gate harness**
- A fake Smartlead reply goes all the way to a lesson file, a second reply on the same topic loads that
  lesson, and an approve leads to a dry-run send, a log entry and a timer that fires as an event.

**Gate 4:**
- the e2e test above on fakes;
- every run ends in exactly one of `sent | nothing_sent | deferred`;
- a replayed callback doesn't send twice.

### Step 5: Exa and ICP through the inbox (1–2 PRs, scope set by decision D)
- Exa signal hits and the plan and research triggers write `events` for `outbound`. The pipeline is
  unchanged (it already exists).
- Variant selection depends on decision D:
  - **(recommended)** judges as a **pass/fail checklist per ICP**: each judge returns typed findings,
    code counts them and filters. Ranking among the survivors stays with the existing bandit on real
    replies (rule 4);
  - or a scored panel, if Archie overrides rule 4.
- A weekly schedule timer computes the reply and bounce rates per variant in SQL and writes a
  `lessons/variant-results-<week>.md` (numbers from SQL, labelled measured, synthetic excluded per rule
  10).

### Step 6: full session log, provider stats and cost tracker (2 PRs)
- **PR:**
  - `dept_run_steps.kind = model|tool` stores the request and response in R2 (`FILES`, key in `ref`),
    scrubbed by `keys.scrub`, with 90-day retention (config);
  - resume reads `dept_runs` and its steps: the last completed step is skipped, and tool steps rely on
    `external_effects` (no repeats).
- **PR:**
  - `cost_events` gains `latency_ms`, `ok`, `overhead_tokens`, and a failed-call row on error;
  - views give per-provider P50/P90 (computed in TS, since D1 has no percentile), error rate, cache hit
    rate, the department rollup, and approval rate per department per week (first-time approve vs
    reject, from `decisions`);
  - these appear as panels on the existing Analytics page.
- Routing:
  - a `routing` table in the spec (task → provider/model) with one rule in code: a department doesn't
    switch model within a cache TTL for the same prompt prefix;
  - tool-call normalisation in `ModelClient` **only if decision C chooses tool-calling loops**.

### Steps 7–8: later, own plan each
- Multi-department orchestration, `sources.md` generated from the source registry, the interviewer
  agent, forum topics (decision F), dreaming and Vectorize.
- They're planned when step 6's gate passes. Nothing is built for them now.

### PR order summary
| PR | Step | Content | Migration |
|---|---|---|---|
| 1 | 1 | Spec loader, agent → department | — |
| 2 | 1 | `events`, `dept_runs`, inbox DO | core 0054 |
| 3 | 1 | `timers`, `set_followup` | core 0055 |
| 4 | 2 | `actionPolicy`, department cap | none (action type lives in the tool registration) |
| 5 | 3 | Memory store | — (reuses `note_versions`) |
| 6 | 3 | Outbound spec prose (Archie signs) | — |
| 7–8 | 4 | Reply loop, reject-with-reason → lesson, department outbox, e2e gate | core 0056 (`dept_outbox`) |
| 9–10 | 5 | Exa via the inbox, judge checklist, variant lessons | — |
| 11–12 | 6 | Full log, provider stats, routing | telemetry/core cost columns |

## 3. Cut in the simplicity review (feature creep flagged)
- **Credential proxy Worker:** keys.ts already does this inside the registry.
- **Generic outbox:** Telegram and Smartlead dispatchers already exist.
- **Cron every minute:** follow-ups are days apart, so the 5-min cron does.
- **Fold-into-current and interrupt-and-restart policies:** the enum is kept, but only `queue` is built.
- **Forum supergroup:** not with one department.
- **Model screen before actions:** comply is deterministic by rule.
- **Coinbase wallet:** nothing in steps 1–6 spends from it.
- **Full RRULE support:** two recurrence shapes only.
- **`sources.md` copy:** generated from the registry later.
- **Moving all 13 cron jobs onto the inbox.**
- **Separate R2 memory store:** the Vault already versions (decision B).
- **"Sandboxes":** none exist.
- **Compaction flush:** there are no long sessions.

## 4. Decisions needed from Archie before PR 1
- **A. Freeze.**
  - **Recommend:** build steps 1–4 in dry-run on this branch while go-live continues. Nothing touches
    production until you approve each gate.
  - Or wait until the first 50 real sends.
- **B. Memory store.**
  - **Recommend:** the Vault (D1 `note_versions`), which already gives versions, rollback, provenance
    and a viewer.
  - Or R2 as asked. I'll check the current R2 docs on object versioning first. If R2 can't version, we
    would build versioning ourselves, which duplicates the Vault.
- **C. Agent loop shape.**
  - **Recommend:** keep "model returns typed JSON, code acts", so `set_followup` and sends are applied
    by code through the registry. That is model-agnostic with no tool-call normalisation.
  - Or free tool-calling loops, which add normaliser work in step 6.
- **D. Judge panel vs rule 4.**
  - **Recommend:** a pass/fail checklist per ICP, with the bandit ranking the survivors.
  - Or allow model scores, which needs an amendment to rule 4.
- **E. Autonomy.** Confirm the department level is a ceiling over the existing node rungs, with levels
  as in step 2. Level 0 at the start.
- **F. Telegram.** Keep the private chat until department #2.
- **G. Drop** the proxy Worker, the model screen and the wallet work. `wallet_spend` stays blocked by
  policy.
- **H. Timers on the 5-min cron.**
- **I. Mid-run policy:** only `queue` built.
- **J. Numbers to set** (all marked assumed):
  - outbound `daily_spend_gbp` (suggest £5);
  - `approval_threshold_gbp` (suggest £0 while at level 0);
  - follow-up delay after an unanswered reply (suggest 4 days);
  - `memory.max_context_tokens` (suggest 6,000).

## 5. Verification
- Every PR: `pnpm check` (typecheck, lint, 1,600+ tests) green; new tests per guardrail (CLAUDE.md §0.5).
- Each step: `pnpm gate:dept --step N` writes `docs/gates/dept-stepN.md` with one line per test, on
  fakes and in dry-run with no spend. Then stop for Archie.
- Step 4 is the proof: the e2e test runs a fake Smartlead reply webhook → event → inbox DO → memory
  load → draft → deferred card → Telegram reject with reason → lesson file v1 → second reply loads the
  lesson → approve → dry-run send recorded once → log entry → timer → event.
- After approval, this plan is saved as `brain/build-reports/departments-plan.md` and the decisions go
  in `docs/decisions.md`.
