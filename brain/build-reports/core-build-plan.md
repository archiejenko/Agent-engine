---
type: build-report
date: 2026-12-12
status: Phase 0 plan (no code). Waiting for Archie
branch: claude/agent-engine-core-bx9mjs (planned base: claude/outbound-engine-overhaul-gjxc6p @ cb47f5f)
reads: CLAUDE.md, PLAN.md (v4), docs/decisions.md, docs/progress.md, brain/build-reports/*, every
  migration, apps/api/wrangler.jsonc; on the outbound branch: PLAN-outbound.md, its decisions,
  progress and gate reports, packages/{infra,guardrails,nodes,ports}, docs/runbooks/outbound-go-live.md
---

# Agent Engine core build: Phase 0 audit and plan

## 0. The short answer

**Most of what this prompt asks for is already built. It sits on a branch that isn't merged yet.**

- `claude/outbound-engine-overhaul-gjxc6p` is 490 files and about 77,600 lines ahead of the default
  branch. It contains the integrations work, v4 Phases 3–5 and the outbound overhaul through Phase 8
  preflight. That includes Exa, Apify, Smartlead, treg, NeverBounce and Gemini, ICP research from a URL
  (up to 10 ICPs, with TAM), Market Map, list building, enrichment, verification, send and reply, and
  hard spend caps.
- Its last progress line (2026-12-12) reads: **"no more changes before Gate A"**. It's waiting for
  your setup list.
- **Not built anywhere:** a unified ticket layer, Telegram, the watcher/fixer loop, manual revenue
  entry, and a few columns (ticket, agent and provider on costs).
- **The Cloudflare Agents SDK isn't used.** The engine runs its agents as roles inside one graph
  interpreter on Cloudflare Workflows, with Durable Objects. That was approved in the graph plan
  (2026-11-18). §3.2 explains why I recommend keeping it.

**My recommendation.** Build only the gaps, on top of the outbound branch. Don't rebuild or duplicate
anything. Concretely:

- the ticket layer, as a thin layer over the existing tables;
- the ticket and agent columns on the cost ledger, plus a ticket-level cap;
- Telegram, as a second door onto the **one** decisions queue (rule 18);
- the analytics gaps;
- the watcher and fixer, built on the circuit breakers that already exist.

That is roughly a quarter of the work the prompt describes.

---

## 1. Where the code actually is

| Branch | What's on it | Merged into default? |
|---|---|---|
| `claude/nifty-curie-91l1nq` (default, `f46f074`) | v4 Phases 1–2, OS M0/M0b | — |
| `claude/agent-engine-integrations-plan-ubjrgs` | Integrations I1–I3, v4 Phases 3, 4, 4b, 4c, 5 | No (already inside the outbound branch) |
| `claude/prod-first-load` | `prod:first-load` | No (already inside the outbound branch) |
| **`claude/outbound-engine-overhaul-gjxc6p`** (`cb47f5f`, today) | All of the above, plus outbound Phases 1–7 and the Phase 8 preflight. Core migrations up to `0047`, facts `0009`, telemetry `0006` | **No** |
| this branch | the default branch, plus this plan | — |

**Health of the outbound branch, checked in this session from a fresh clone:** typecheck passed, lint
passed (16 warnings, 0 errors), and **186 test files, 1,592 of 1,592 tests passed**.

**Conflict with your own freeze.** You froze the outbound branch on 2026-12-12 until Gate A. Building
this on top of it doesn't change that branch: the work happens here and merges later. Decision **A**
(§10) asks how you want to sequence it.

---

## 2. What exists vs what's missing

Legend: ✅ built (outbound branch) · 🟡 partly · ❌ missing.

### 2.1 Ticket layer (prompt Phase 1)

| Prompt asks for | What exists today | Gap |
|---|---|---|
| `tickets` as the single source of truth | Work is spread over `tasks` (per-company playbook work, its own state machine), `opportunities` (= campaigns, v4 lifecycle), `idea_cards` + `hypotheses` (Ideas feed), `experiments`, `breaker_trips`, `alerts`, `graph_runs` | ❌ No single work item that links them |
| `ticket_events` (append-only) | Logs exist per area: `run_log`, `agent_actions`, `audit_log`, `decision_log`, `allocation_events`, `node_autonomy_events` | ❌ No per-ticket timeline |
| `approvals` (question, options, decision, channel, comment) | ✅ `decisions` (summary, options, recommended, safe default, deadline, chosen option) resolved only through `decide()` → `owner_approvals` (rule 18). **A table called `approvals` already exists**: per-step playbook approvals, a different thing | 🟡 Needs `ticket_id`, `channel` and `comment` on `decisions`, not a new table |
| One function owns `status` | ✅ for tasks (`packages/infra/src/tasks.ts`), opportunities (the lifecycle) and decisions | ❌ for tickets |
| Approval before new campaign spend, new-lead sends, or going over a cap | ✅ Campaign allocations are approved on the plan card; the first 50 real sends each need approval; a cap hit opens `top_up_or_pause` | 🟡 Must also move the ticket to `awaiting_approval` / `blocked` |
| Cost to serve and cost to acquire on idea tickets | `opportunities.observed_cost_to_serve_gbp` / `observed_cac_gbp` (measured after launch). Idea cards carry an EV, not these two | ❌ Ticket fields, plus a refusal when they're missing |
| Ideas feed reads tickets | Ideas reads `idea_cards` | ❌ |

### 2.2 Orchestration (prompt Phase 2)

| Prompt asks for | What exists today | Gap |
|---|---|---|
| Cloudflare Agents SDK, one Durable Object class per role | ❌ Not used. Roles are graph-node roles; one interpreter (`GraphRunWorkflow`) runs every graph; a `RunState` Durable Object per run | See §3.2 (recommend no) |
| Workflows for graph runs (durable, retried, resumable) | ✅ `ae-graph` and `ae-engine` workflows, recorded external effects (rule 17), DLQ | — |
| Graph written to the ticket before it runs | ✅ Compiled `GraphSpec` stored on the opportunity (`compiled_graph`, hash), sandboxed and compiled deterministically | 🟡 Copy the reference and hash onto the ticket |
| Roles: researcher, market_mapper, list_builder, enricher, campaign_manager | ✅ As nodes: `icp_research` (Gemini, grounded) + Exa; `map_cell` / Market Map (treg); `list_build` (Gemini); `contacts_find` (treg) + `verify_email` (NeverBounce); `send` via Smartlead | 🟡 No named "agent" identity across them; add `agents.json` |
| watcher, fixer | ❌ | Phase 6 |
| One wrapper for every model/API call: price lookup, cost row, ticket cap + global cap checked **before** the call, refuse if over | ✅ Tool registry + metered model: reserve on `BudgetObject` before the call, settle after, cost event written at call time; global (£20/day), per-playbook S0–S3, opportunity and stage caps | 🟡 No **ticket** scope, no `agent` / `provider` columns, refusal doesn't touch a ticket |
| Agents talk only through tickets | Today: through tables, graph state and decisions (no side channels, but no tickets) | 🟡 |
| `runs` table | **Name taken**: `runs` = verification ingest runs. Graph runs are `graph_runs` | Add `ticket_id`, `agent`, `error` to `graph_runs` |

### 2.3 Outbound engine (prompt Phase 3): ✅ almost entirely built

| Prompt asks for | Where it is (outbound branch) |
|---|---|
| Track A: URL → up to 10 ICPs with TAM, decision-maker roles | `icp_research@1` (`packages/nodes/src/icp-research.ts`, `origins.json max_icps: 10`), `candidate_icps`, segments with `offer_research_id`, title targets per market |
| Track B: signals | Existing detectors → `origin = signal` campaigns |
| Track C: treg Local Business | `map_cell@1` via treg/MapsData, `paid_own_use` lane (D2) |
| Market mapping first (UK + US) | `market_cells` (GM + Tampa Bay), registry counts (CH, Census), Map tab |
| No sends until the campaign is approved | ✅ Allocation gate at every entry point, plan card through `/decide` |
| Gemini list building → treg enrichment → NeverBounce (invalid dropped, catch-all flagged) | ✅ `list_build@1`, `contacts_find@1`, `verify_email@1` (catch-all and unknown held and counted) |
| Named decision makers, not role addresses | 🟡 **Opposite default by your own decision (D10/D11):** named people only with an LIA, a live Article 14 page, a CH match and a valid address. See §3.4 |
| Push to Smartlead, campaign created paused | ✅ Smartlead adapter creates campaigns `PAUSED`, tracking settings set |
| Events back (sent/opened/replied/bounced/unsubscribed) | ✅ Webhooks + scheduled pull into `webhook_events`, `touches`, `replies`. **No opens: tracking is off by your I3 decision** (§3.5) |
| Tables: companies, contacts, icps, markets, campaigns, campaign_contacts, email_events | = `businesses`, `contacts`, `segments`/`candidate_icps`, `market_cells`, `opportunities`+`campaign_allocations`, `touches`/`provider_leads`, `webhook_events`+`replies`. Dedupe: one shared deterministic order with quarantine, 200 golden pairs, precision 1.0 |
| Test: 25 contacts, campaign paused, events flow | Fakes: done in outbound Phases 5–7. **Live: this is exactly outbound Phase 8/9 (Gate A).** |

**Gap:** an `email_events` read view (for readability) and links from campaign/ICP tickets. Nothing
else to build.

### 2.4 Analytics and cost tracker (prompt Phase 4)

| Prompt asks for | Today | Gap |
|---|---|---|
| Spend today/week/month; by agent, provider, ticket; budget left | ✅ by day, playbook, node, opportunity, stage, cost kind, origin (`spend_split`, `live_runs`, Budgets page) | ❌ by agent, provider and ticket (the columns don't exist) |
| Sends, bounce, reply, positive reply per campaign and per ICP | ✅ per campaign (Missions funnel, with cost per step) | 🟡 per ICP; **open rate impossible** (§3.5); meetings not tracked |
| Cost per verified lead / reply / positive reply; revenue vs spend | ✅ P&L per opportunity (`economics.ts`), cost per step | 🟡 the three named ratios as panels |
| `revenue_events` with manual entry; payments-webhook stub | `revenue_events` + `opportunity_sales` exist (Stripe, x402 only); Stripe webhook already built | ❌ `manual` rail + entry form. No stub needed (the real one exists) |
| Every number traces to rows | ✅ house rule since the data layer plan | — |

### 2.5 Telegram approvals (prompt Phase 5): ❌ nothing exists

Today you get decisions on the **Needs you** page and a daily digest **on the dashboard** (`digests`).
Nothing is pushed to your phone.

### 2.6 Self-healing loop (prompt Phase 6)

| Prompt check | Today | Gap |
|---|---|---|
| Failed / stalled runs | DLQ → `dead_letter` decision; health page; "acting now" rule | 🟡 No "stalled past expected duration" rule |
| Bounce rate per campaign > 3% | ✅ `bounce_spike` breaker auto-pauses + one exception card | Incident ticket |
| Negative replies trending / unsubscribe spike | ✅ `opt_out_spike`, `complaint_rate` (hostile replies count as complaints) | 🟡 No sentiment *trend* rule |
| Spend velocity vs trailing average | 🟡 `spend_overrun` (vs cap) | ❌ vs trailing average |
| Tickets blocked > 24h | — | ❌ (needs tickets) |
| Integration errors (auth, rate limits) | ✅ `key_failing` decision pauses only dependent playbooks; schema drift breaker | Incident ticket |
| Incident tickets, fixer, max 2 attempts, escalate to Telegram | ❌ | Phase 6 |
| Fixers can't send, raise budgets or approve; agents can't change guardrails | ✅ Rule 14 architecture tests, `packages/guardrails` read-only to agents, CODEOWNERS | Extend the tests to the fixer |

---

## 3. Where I think the prompt is wrong, or conflicts with rules you've approved

Each one has a recommendation; the ones that need your call are in §10.

1. **"Read the repo, the DB may be Supabase."** It's **D1** (three databases). It stays on D1 (v4
   decided this). Nothing here needs Supabase.
2. **Cloudflare Agents SDK, one Durable Object class per role (biggest one).** Current docs
   (checked 2026-12-12) say an agent is a Durable Object with the SDK's Lifecycle installed. It gives
   per-agent state, scheduling, WebSockets, and `AgentWorkflow` for running Workflows from an agent.
   The engine already has:
   - durable steps;
   - retries;
   - resume;
   - human-in-the-loop waits;
   - per-run state in a Durable Object;
   - a deterministic compiler that refuses unsafe graphs;
   - recorded external effects (rule 17).

   A second orchestration path means two places to enforce caps and kill switches. That's exactly the
   "parallel system" this prompt says not to build, and the graph plan's rule is "one interpreter runs
   every graph". **Recommendation:** don't adopt it. "Agent" becomes a named identity in
   `packages/config/src/agents.json`: role, the nodes and tools it may run, its model and its daily
   cap. It's stamped on every ticket, run and cost row. You get per-agent cost and accountability
   without a second runtime. If you still want the SDK, the narrowest safe use is the watcher's
   15-minute schedule, but the existing cron already does that for free.
3. **`approvals` as a new table.** Rule 18 says there is one decisions queue and one recorded-approval
   path. The name is also taken. **Recommendation:** extend `decisions` (`ticket_id`, `channel`,
   `comment`) and add a read-only view, `ticket_approvals`, with the prompt's column names.
4. **"Named decision makers, not role addresses (no info@ unless I approve)."** On 2026-12-07 you
   decided the opposite default for legal reasons:
   - D10/D11: business-controlled role addresses are the norm;
   - named people only with an LIA and a live Article 14 notice (UK GDPR);
   - US D12 rules for finder contacts.

   Flipping the default means every UK campaign needs the LIA and the notice page before it sends.
   **Your call (decision C).** My recommendation is to keep D10/D11 and add a per-campaign "role
   addresses allowed" switch on the campaign ticket, defaulting to the current rule.
5. **Open rate.** Tracking was turned off on purpose (I3: open pixels hurt deliverability, and Apple
   Mail makes opens meaningless). The analytics page shows "not tracked", not a number. Reply and
   positive-reply rates are the real signals.
6. **"Phase 3 done when: campaign created in Smartlead and events flow back."** Live, that is outbound
   Phase 8/9, which waits on your Gate A setup. I won't redo it. Phase 3 here = link it to tickets,
   test on fakes, and Gate A is the live proof.
7. **`/resume` from Telegram.** `/pause` sets the global kill switch (safe). Turning external actions
   **back on** from a chat app would bypass rule 9 (dry run stays on until a recorded go-live). The
   phone is also outside Cloudflare Access. **Recommendation:** `/resume` un-pauses the queue only.
   Going live, raising a spend tier and L3 stay dashboard-only (decision D).
8. **Telegram as a new approval surface.** It's a second front door, outside Access. Guards:
   - check the secret-token header;
   - check your chat ID **and** your user ID;
   - every button carries a signed, single-use nonce, checked against the open decision;
   - decisions above a money limit show "approve on the dashboard" instead of a button (decision D);
   - messages never include a contact's personal name or email (UK GDPR: Telegram is a third-party
     processor). They carry company, campaign, money and risk only.
9. **Order of phases.** The outbound engine exists, and you're on your phone for Gate A. Telegram is
   worth more sooner than analytics. **Recommendation:** tickets → orchestration glue → **Telegram** →
   outbound wiring + analytics gaps → watcher (decision B).
10. **Self-healing fixes must be code, not an LLM.** A known reversible fix is a closed list of
    deterministic actions: re-enqueue a dead letter, pause a campaign, re-verify a list, mark a source
    paused. An LLM only writes the explanation on the incident. "Swap a failing list source" can start
    new paid calls, so it becomes a **proposal** (a decision), not an auto-fix. "Retry" never repeats
    an external action unless the tool confirms the first attempt didn't happen (rule 17).
11. **"Every piece of agent work is a ticket."** There are thousands of per-company `tasks`. One
    ticket each would bury your queue. **Recommendation:** tickets are the units you'd recognise (an
    idea, a campaign, an ICP research job, an incident, a fix). Every `tasks` row and graph run must
    point at a parent ticket. `createTask` refuses one without it (tested).

---

## 4. Design (gaps only)

### 4.1 Ticket layer

- **One module, `packages/infra/src/tickets.ts`, owns the ticket status.** `transitionTicket(id, to,
  {actor, reason})` holds the transition table, writes the `ticket_events` row and the status in one
  batch, and throws on an invalid move. A static architecture test fails if any other file writes
  `tickets.status`.
- **Transitions:**

  ```
  proposed → awaiting_approval | approved* | cancelled
  awaiting_approval → approved | cancelled | proposed (rejected with edits)
  approved → in_progress | cancelled
  in_progress → blocked | done | failed | cancelled
  blocked → awaiting_approval | in_progress | failed | cancelled
  ```

  \*`proposed → approved` is allowed only when `requires_approval = 0`.
- **`requires_approval` is computed in code, never set by an agent.** It is true for:
  - a campaign ticket;
  - anything that spends on a new campaign;
  - a first send to new leads;
  - any ticket whose spend would pass its cap.
- **Idea tickets** can't enter `awaiting_approval` without:
  - `cost_to_serve_gbp`;
  - `cost_to_acquire_gbp`;
  - a basis for each (`measured` / `estimated: <how>` / `assumed`, rule 23).
- **Approvals.**
  - Entering `awaiting_approval` opens exactly one `decisions` row (`ticket_id` set).
  - Resolving it through `decide()` (dashboard or Telegram) writes `owner_approvals` and a
    `ticket_events` `decision` row, then transitions the ticket.
  - A **defaulted** decision goes to `cancelled` or stays `blocked`, never `approved` (rule 19).
- **Links.** Each ticket has `subject_ref` (for example `opportunity:<id>@<v>`, `idea_card:<id>`,
  `breaker_trip:<id>`). `tasks`, `graph_runs` and `cost_events` get a `ticket_id`. The Ideas feed
  lists idea tickets joined to their card.

### 4.2 Orchestration glue

- **`agents.json` (Zod-validated):** one entry per role:
  - `researcher`, `market_mapper`, `list_builder`, `enricher` and `campaign_manager` map onto the
    existing nodes;
  - `watcher` and `fixer` are new;
  - each entry lists `nodes`, `tools`, `model` and `daily_cap_gbp`.

  The registry refuses a tool call whose agent isn't allowed that tool.
- **Cost wrapper.** The existing reserve → call → settle path gains a **ticket scope** on
  `BudgetObject` (the ticket's cap) next to the global and playbook scopes. A refusal:
  - writes a `cost_block` ticket event;
  - moves the ticket to `blocked`;
  - opens a `top_up_or_pause` decision tied to the ticket.

  Cost events get `ticket_id`, `agent` and `provider`, stamped by the meter.
- **Graph on the ticket.** Before a run starts, its compiled graph id, version and hash and its node
  → agent map are written to `tickets.graph`. The run refuses to start if the hash on the ticket
  doesn't match.
- **Errors.** `graph_runs.error` gets the last error, scrubbed of keys.

### 4.3 Telegram

> **Superseded by the detailed plan** `brain/build-reports/core-phase3-telegram-plan.md` (2026-12-13,
> written after reading the Bot API 10.5 docs). The summary below is the original outline.

- **Route.** `POST /webhooks/telegram` on the existing Worker, under `/webhooks/*`, which already
  runs before Access. It needs a confirmation that the Access app bypasses this path, as it does for
  the Smartlead webhooks.
- **Checks, in order** (fail closed, and answer 200 to Telegram so it doesn't retry):
  1. the secret header matches;
  2. the `update_id` hasn't been seen;
  3. the chat ID and user ID are yours;
  4. for a button, the nonce is valid and its decision still open.
- **Outbound.** A `notify` job on the existing cron sends:
  - new `awaiting_approval` decisions, with Approve / Reject / Ask buttons;
  - immediate alerts (cap hit, bounce threshold, watcher escalation);
  - the 08:00 Europe/London digest. The cron runs in UTC, so the job checks London time; that covers
    the clock change.
- **Ask.** It sends a force-reply prompt. Your reply text is stored as a `question` ticket event. The
  owning agent answers from the ticket's events and verified facts only (one model call, on the cost
  ledger). The buttons stay live.
- **Commands:**
  - `/status`, `/pending`, `/spend` (read-only);
  - `/pause` (global kill switch ON);
  - `/resume` (queue only, see §3.7).
- **One adapter.** `TelegramPort` (real + fake) in `packages/ports`. Its token is injected only
  through `keys.ts` (rule 20).

### 4.4 Outbound wiring and analytics

- **Outbound.** The plan card's approved campaigns become `campaign` tickets. ICP research becomes a
  `task` ticket, and its proposed ICPs become `idea` tickets with cost to serve and acquire filled
  from offer research and Market Map numbers. Allocations and graph runs point at the tickets.
- **Analytics:** panels for spend by agent, provider and ticket; per-ICP outbound rates; cost per
  verified lead, reply and positive reply; manual revenue entry (labelled "manual", in the P&L,
  **not** fed to learning, rule 12). Mobile-first in the existing kit.

### 4.5 Watcher and fixer

> This is "Phase 6" in the original prompt's numbering and Phase 5 in the approved order (B).

- **Watcher.** The `watcher` job runs every 15 minutes, gated on the existing `*/5` cron, so there's
  no new trigger. It runs deterministic checks and opens one `incident` ticket per finding, deduped on
  an open finding key, with the evidence rows attached:
  - the six in §2.6;
  - reusing `evaluateBreakers` for bounce, complaint and opt-out;
  - new rules for stalled runs, spend velocity, sentiment trend and tickets blocked over 24 hours.
- **Fixer.** For a finding on the allow-list, the watcher opens a child `fix` ticket and the fixer
  runs **one** deterministic action from `packages/guardrails/src/fixes.ts`:
  - each action logs a `fix_action` event with before and after state;
  - at most 2 attempts per incident, counted on the incident ticket;
  - anything else escalates to Telegram with no action.
- **Hard limits: a deny-list at the action layer (Archie, 2026-12-13; required).** Per-agent tool lists
  were dropped in Phase 2, so the limit can't come from tool lists or prompts. The `watcher` and
  `fixer` are refused **in code** from:
  - starting or resuming sends;
  - creating or launching campaigns;
  - raising any budget, cap, spend tier, pool or autonomy level;
  - approving or deciding any ticket or decision;
  - changing guardrails or any kill switch.
  How it's enforced:
  - **Where the list lives.** `packages/guardrails/src/agent-limits.ts` is read-only to agents
    (rule 14). It holds the deny-list as action classes, and `assertAgentMay(actor, action)`.
  - **Who calls the check.** Every function that performs one of those actions calls it with the
    acting identity first, before any side effect:
    - `decide`, `transitionTicket` (approve), `applyTicketBudget`, `setSpendTier` and the autonomy setters;
    - `setKillSwitch` and the queue/resume paths;
    - the campaign create and launch paths, and the send path;
    - the guardrail config writers.
    `/resume` and the dashboard pass `archie`. Jobs pass their agent id, which is set by the server
    from `agents.json`, never by model output.
  - **The registry too.** `ToolRegistry.call` refuses any tool whose action class is on the
    deny-list when the task's playbook belongs to the watcher or fixer.
  - **Tests:**
    - each denied action, called as `watcher` and as `fixer`, throws and changes nothing;
    - a static test fails if one of those functions stops calling `assertAgentMay`, or if a new
      action-performing function is added without being classified;
    - an architecture test fails if `fixes.ts` or any watcher module imports a send, approve, decide,
      tier, budget or kill-switch writer;
    - a fix action that tries one of them at runtime is refused and escalates instead.
- **Watcher checks are plain database queries (Archie, 2026-12-13; required).** Every 15-minute check
  is a deterministic SQL/TypeScript query with **no model call**.
  - A model is called only when a check produces a finding, and only to explain that incident:
    - one call per new incident (deduplicated on the finding key);
    - held under the watcher's £1/day cap and the global cap.
  - If the cap refuses the call, the incident still opens, with a deterministic summary.
  - The watcher's check modules don't take a `ModelClient` at all (architecture test).
  - A simulated quiet day (96 ticks, no findings) makes **zero** model calls and writes £0 of watcher
    cost (test).
  - A day with three findings makes exactly three calls (test).

---

## 5. Schema (migration SQL)

All numbering is after the outbound branch: **core `0048`–`0050`**. Each has a `.down.sql` file, as
the outbound migrations do. Facts and telemetry are unchanged. Every table goes in
`placement.ts`, in **core**: tickets, events, decisions and cost events must batch together.

```sql
-- core/0048_tickets.sql
CREATE TABLE tickets (
  ticket_id TEXT PRIMARY KEY,                       -- tk_<ulid>
  type TEXT NOT NULL CHECK (type IN ('idea','campaign','task','incident','fix')),
  title TEXT NOT NULL,
  summary TEXT NOT NULL,
  -- Written ONLY by transitionTicket() (packages/infra/src/tickets.ts); a test enforces it.
  status TEXT NOT NULL DEFAULT 'proposed' CHECK (status IN
    ('proposed','awaiting_approval','approved','in_progress','blocked','done','failed','cancelled')),
  priority TEXT NOT NULL DEFAULT 'normal' CHECK (priority IN ('low','normal','high','urgent')),
  parent_ticket_id TEXT REFERENCES tickets (ticket_id),
  created_by TEXT NOT NULL,                         -- agent id from agents.json, or 'archie'
  assigned_agent TEXT,
  subject_ref TEXT,                                 -- 'opportunity:<id>@<v>', 'idea_card:<id>', 'breaker_trip:<id>'…
  budget_cap_gbp REAL NOT NULL DEFAULT 0 CHECK (budget_cap_gbp >= 0),
  requires_approval INTEGER NOT NULL DEFAULT 0,     -- computed in code, never by an agent
  approved_at TEXT,
  approval_id TEXT,                                 -- owner_approvals.id
  cost_to_serve_gbp REAL CHECK (cost_to_serve_gbp IS NULL OR cost_to_serve_gbp >= 0),
  cost_to_serve_basis TEXT,                         -- 'measured' | 'estimated: …' | 'assumed'
  cost_to_acquire_gbp REAL CHECK (cost_to_acquire_gbp IS NULL OR cost_to_acquire_gbp >= 0),
  cost_to_acquire_basis TEXT,
  graph TEXT,                                       -- json: {graph_id, version, hash, nodes:[{id, kind, agent}], edges}
  graph_hash TEXT,
  market TEXT CHECK (market IN ('UK','US')),
  finding_key TEXT,                                 -- incidents: dedupe key for an open finding
  fix_attempts INTEGER NOT NULL DEFAULT 0,
  synthetic INTEGER NOT NULL DEFAULT 0,
  dry_run INTEGER NOT NULL DEFAULT 1,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  closed_at TEXT,
  -- Ideas can't wait for approval without both costs and their basis (also checked in code).
  CHECK (type <> 'idea' OR status NOT IN ('awaiting_approval','approved','in_progress','done')
         OR (cost_to_serve_gbp IS NOT NULL AND cost_to_acquire_gbp IS NOT NULL
             AND cost_to_serve_basis IS NOT NULL AND cost_to_acquire_basis IS NOT NULL))
);
CREATE INDEX tickets_status ON tickets (status, type, updated_at);
CREATE INDEX tickets_parent ON tickets (parent_ticket_id);
CREATE INDEX tickets_subject ON tickets (subject_ref);
CREATE UNIQUE INDEX tickets_open_finding ON tickets (finding_key)
  WHERE finding_key IS NOT NULL AND status NOT IN ('done','failed','cancelled');

CREATE TABLE ticket_events (
  seq INTEGER PRIMARY KEY,
  event_id TEXT NOT NULL UNIQUE,                    -- idempotent: a replayed step adds nothing
  ticket_id TEXT NOT NULL REFERENCES tickets (ticket_id),
  at TEXT NOT NULL,
  actor TEXT NOT NULL,                              -- agent id, 'archie', 'system'
  kind TEXT NOT NULL CHECK (kind IN ('created','status','comment','decision','agent_message',
    'question','answer','cost_block','fix_action','link','graph')),
  from_status TEXT,
  to_status TEXT,
  body TEXT NOT NULL DEFAULT '{}',                  -- json; fix_action = {action, before, after}
  synthetic INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX ticket_events_ticket ON ticket_events (ticket_id, seq);
-- Append-only (also enforced in code and tested on SQLite and D1).
CREATE TRIGGER ticket_events_no_update BEFORE UPDATE ON ticket_events
  BEGIN SELECT RAISE(ABORT, 'ticket_events is append-only'); END;
CREATE TRIGGER ticket_events_no_delete BEFORE DELETE ON ticket_events
  BEGIN SELECT RAISE(ABORT, 'ticket_events is append-only'); END;

-- Links from the existing tables (plain columns; no change to existing rows).
ALTER TABLE tasks ADD COLUMN ticket_id TEXT;
ALTER TABLE graph_runs ADD COLUMN ticket_id TEXT;
ALTER TABLE graph_runs ADD COLUMN agent TEXT;
ALTER TABLE graph_runs ADD COLUMN error TEXT;
ALTER TABLE cost_events ADD COLUMN ticket_id TEXT;
ALTER TABLE cost_events ADD COLUMN agent TEXT;
ALTER TABLE cost_events ADD COLUMN provider TEXT;  -- 'anthropic','gemini','treg','neverbounce','smartlead','exa','apify','cloudflare'…
CREATE INDEX cost_events_ticket ON cost_events (ticket_id, at);
CREATE INDEX cost_events_agent ON cost_events (agent, at);

-- The one decisions queue gains the ticket link and the channel it was answered on.
ALTER TABLE decisions ADD COLUMN ticket_id TEXT;
ALTER TABLE decisions ADD COLUMN channel TEXT CHECK (channel IS NULL OR channel IN ('dashboard','telegram'));
ALTER TABLE decisions ADD COLUMN comment TEXT;
CREATE INDEX decisions_ticket ON decisions (ticket_id);

-- Read-only views (no second source of truth).
CREATE VIEW ticket_spend AS
  SELECT ticket_id, SUM(amount_gbp) AS spent_gbp,
         SUM(CASE WHEN dry_run = 0 THEN amount_gbp ELSE 0 END) AS real_spent_gbp
  FROM cost_events WHERE ticket_id IS NOT NULL AND synthetic = 0 GROUP BY ticket_id;
CREATE VIEW ticket_approvals AS
  SELECT d.ticket_id, d.created_at AS requested_at, d.summary AS question, d.options,
         d.chosen_option AS decision, d.decided_at, d.channel, d.comment, d.status
  FROM decisions d WHERE d.ticket_id IS NOT NULL;
```

```sql
-- core/0049_telegram.sql
CREATE TABLE telegram_updates (                     -- idempotency: each update handled once
  update_id INTEGER PRIMARY KEY,
  received_at TEXT NOT NULL,
  kind TEXT NOT NULL,                               -- 'callback','message','command','ignored'
  accepted INTEGER NOT NULL,                        -- 0 = refused (wrong chat/user, bad nonce…)
  error TEXT
);
CREATE TABLE telegram_messages (                    -- what we sent; never message bodies with personal data
  chat_id TEXT NOT NULL,
  message_id INTEGER NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('approval','ask_prompt','answer','digest','alert','command_reply')),
  decision_id TEXT,
  ticket_id TEXT,
  nonce_hash TEXT,                                  -- sha-256 of the single-use button nonce
  nonce_used_at TEXT,
  sent_at TEXT NOT NULL,
  edited_at TEXT,
  PRIMARY KEY (chat_id, message_id)
);
CREATE INDEX telegram_messages_decision ON telegram_messages (decision_id);
```

```sql
-- core/0050_manual_revenue.sql
-- SQLite can't change a CHECK, so revenue_events is rebuilt through a copy table (as 0047 did);
-- every row is kept (tested). Adds the 'manual' rail, the ticket and campaign links and who entered it.
-- rail IN ('stripe','x402','manual'); + ticket_id, campaign_id (= opportunity_id), entered_by, note.
-- Manual rows: reference 'manual:<ulid>', test_mode 0, shown as "manual" everywhere, never read by
-- learning or allocators (rule 12). Down file: drops manual rows after exporting them to R2.
```

The exact `0050` SQL depends on `revenue_events` as the outbound branch has it. I'll write it from
that table at build time and show it in the Phase 4 gate.

---

## 6. File and module layout (new or changed)

```
packages/contracts/src/tickets.ts         Ticket, TicketEvent, transitions (Zod) + tests
packages/contracts/src/telegram.ts        the Telegram update/callback shapes we accept (Zod; unknown → ignored)
packages/config/src/agents.json           the 7 agent roles → nodes, tools, model, daily cap
packages/config/src/watcher.json          watcher thresholds (non-breaker ones; breaker thresholds stay in guardrails.json)
packages/storage/migrations/core/0048–0050 (+ .down.sql); placement.ts entries; Storage methods + suite tests
packages/infra/src/tickets.ts             create, transitionTicket (the ONLY status writer), links, approval hook
packages/infra/src/budget.ts              + ticket scope (existing file)
packages/infra/src/notify.ts              what goes to the phone, when (approvals, alerts, digest at 08:00 London)
packages/infra/src/watcher.ts             deterministic checks → incident tickets
packages/guardrails/src/fixes.ts          the closed list of reversible fixes (read-only to agents, CODEOWNERS)
packages/ports/src/telegram.ts            TelegramPort: real (fetch, timeout, retry/backoff) + fake
apps/api/src/telegram-route.ts            POST /webhooks/telegram: secret header, chat+user check, nonce, idempotency
apps/api/src/tickets-routes.ts            /api/tickets (list, detail with events), manual revenue entry
apps/dashboard/src/Tickets.tsx            ticket list + timeline (existing kit, 390 px first); Ideas reads tickets
tests/architecture.test.ts                + only tickets.ts writes tickets.status; fixer can't reach send/approve/tier
```

---

## 7. Secrets

**Already in `keys.json`** (pasted on Controls → Keys into Secrets Store, rule 20; see
`docs/runbooks/keys.md`):

| Key | What it's for |
|---|---|
| `ANTHROPIC_API_KEY` | Claude |
| `GEMINI_API_KEY` | Gemini |
| `EXA_API_KEY` | Exa |
| `APIFY_TOKEN` | Apify |
| `TREG_API_TOKEN` | treg |
| `NEVERBOUNCE_API_KEY` | NeverBounce |
| `SMARTLEAD_API_KEY`, `SMARTLEAD_WEBHOOK_SECRET` | Smartlead |
| `CH_API_KEY`, `CH_STREAM_KEY` | Companies House |
| `STRIPE_SECRET_KEY`, `STRIPE_WEBHOOK_SECRET` | Stripe (test mode) |
| `GITHUB_AGENT_PAT` | GitHub (unused here) |
| `CDP_*` | out of scope (x402/Coinbase); not touched |

The one Worker secret set by hand: `cd apps/api && npx wrangler secret put CF_SECRETS_TOKEN`.

**New for this build:**

| Name | Kind | How you set it |
|---|---|---|
| `TELEGRAM_BOT_TOKEN` | secret | Create the bot with @BotFather; paste it on Controls → Keys (Secrets Store). Or, if you'd rather not use the Keys page: `cd apps/api && npx wrangler secret put TELEGRAM_BOT_TOKEN` |
| `TELEGRAM_WEBHOOK_SECRET` | secret (random, you generate) | Same. It's sent to Telegram once in `setWebhook` and checked on every update |
| `TELEGRAM_CHAT_ID`, `TELEGRAM_USER_ID` | not secret | `wrangler.jsonc` → `vars`. You get them by messaging the bot once; the gate script prints them |

No other new keys. I won't create, guess or read any value.

---

## 8. Docs checked (2026-12-12)

| Doc | Result |
|---|---|
| Cloudflare Agents SDK | Read. An agent = a SQLite-backed Durable Object with the SDK Lifecycle; it can be added to an existing Durable Object without subclassing. `AgentWorkflow` (`agents/workflows`) runs Workflows from an agent with RPC back. Needs `nodejs_compat` (already on) |
| Cloudflare Workflows | Read. Steps: default 5 retries, exponential backoff, 10-minute timeout per attempt (keep timeouts ≤ 30 min); 10,000 steps per instance by default (25,000 max); `waitForEvent` timeout 1 s–365 days (24 h default), and a timed-out wait fails the instance unless caught; step results ≤ 1 MiB; `waiting` instances don't use concurrency; saga-style `rollback` per step is now available; Workflows can carry `schedules` (cron) directly |
| Telegram Bot API | **Read 2026-12-13** (Bot API 10.5, 22 Nov 2026; Bot FAQ; webhook guide) once Archie allowed core.telegram.org. Facts used and where they apply: `core-phase3-telegram-plan.md` §0 |
| Exa, Smartlead, treg, NeverBounce, Gemini | Read first-hand by the integrations and outbound sessions (2026-12-01 to 12-07, cited in `PLAN-outbound.md` §0.4 and the decisions log). No new calls to them are planned here. If a phase touches one, its docs are re-read then |

---

## 9. Risks

1. **Two "status" fields.** A campaign ticket says `in_progress` while its opportunity says `paused`.
   Mitigation:
   - the ticket is the *work* status and the opportunity the *business* lifecycle;
   - `transitionTicket` and the lifecycle functions update each other in one batch, through a fixed
     mapping table;
   - a nightly consistency check opens an incident on any mismatch.
2. **Telegram is outside Access.** If the bot token leaks, someone can send you fake messages but
   can't approve anything: approvals need your user ID, the chat ID and a single-use nonce tied to an
   open decision. If your Telegram account is taken over, they can approve up to the money limit
   (decision D). They can't go live, raise a tier or grant L3.
3. **Personal data to Telegram.** Messages carry business-level detail only. The digest and alerts
   are tested for email addresses and named people.
4. **Building on a frozen branch.** If outbound changes before Gate A, merging this later brings
   conflicts. Mitigation: no edits to outbound files except one-line hooks (ticket ids, cost columns),
   listed at each gate.
5. **Merge size.** The outbound branch isn't on `main` yet, so the deploy path still runs the old
   code. Nothing here deploys until you merge and run the Deploy workflow (cloud sessions never
   deploy).
6. **D1 triggers.** The append-only triggers are tested on Miniflare's D1 in the storage suite. If D1
   refuses them, the code check and its test still stand, and I'll say so at the gate.
7. **Watcher noise.** A new rule could flood your phone. Every new rule starts in "record only" for
   7 days (incident tickets, no Telegram), then alerts. Breaker-based ones alert at once, as today.

---

## 10. Decisions for you (my recommendation first)

- **A. Base and sequencing.**
  - *(Recommended)* I merge the outbound branch tip (`cb47f5f`) into this branch as step 0, run the
    full suite, and build here in parallel. Nothing merges to `main` before Gate A is through.
  - Or: wait until you've merged outbound, then branch from `main`.
- **B. Phase order.**
  - *(Recommended)* 1 tickets → 2 orchestration glue → 3 Telegram → 4 outbound wiring + analytics →
    5 watcher/fixer.
  - Or: the prompt's order (analytics before Telegram).
- **C. Named people vs role addresses.**
  - *(Recommended)* Keep D10/D11 as the default, with a per-campaign "role addresses allowed" switch.
  - Or: make named decision makers the default. That needs the LIA and the Article 14 page live
    first.
- **D. What Telegram may approve.**
  - *(Recommended)* Any open decision up to **£50** at stake. Above that, and for going live, spend
    tiers and L3, a "decide on the dashboard" link. `/resume` un-pauses the queue only.
  - Pick another limit, or allow everything.
- **E. Cloudflare Agents SDK.**
  - *(Recommended)* Not adopted; agents are named identities in `agents.json` on the existing runtime.
  - Or: adopt it, and I'll write a separate plan for what moves.
- **F. Numbers that are yours** (needed by Phase 5; defaults in brackets, labelled assumed until you
  confirm):
  - stalled-run limit per role [3× the role's median run time, minimum 30 min];
  - spend-velocity alert [today's spend > 2.5× the trailing 7-day hourly average and > £2];
  - negative-reply trend [share of negative replies over the last 50 replies up 10 points on the
    previous 50];
  - unsubscribe spike, bounce and complaint thresholds [the existing breaker values in
    `guardrails.json`; bounce 3%, as you wrote].

---

## 11. Phases, gates and what each costs to run

Each phase ends with:

- `pnpm check` green;
- a gate script (`pnpm gate:core --phase N` → `docs/gates/core-phaseN.md`);
- a summary of what changed, how to test it and what it costs;
- **a stop for your approval.**

Everything is dry run (rule 9).

| Phase | Done when (the gate) | Running cost |
|---|---|---|
| 0b Base | Outbound tip merged into this branch; full suite and prod-copy migration rehearsal green | £0 |
| 1 Tickets | Create / transition / log; every invalid transition throws (table test over all 64 pairs); only `tickets.ts` writes status (static test); idea without costs refused; `awaiting_approval` opens one decision and resolving it transitions the ticket; a defaulted decision never approves; Ideas feed reads idea tickets | £0 (D1 rows) |
| 2 Orchestration glue | An approved test ticket runs a two-node graph end to end on the existing runtime, writing runs and costs with ticket and agent; a deliberately low ticket cap refuses the call **before** it runs, blocks the ticket and raises a decision; graph hash on the ticket enforced; `createTask` without a ticket refused | £0 on fakes |
| 3 Telegram | Webhook refuses a wrong secret, chat or user, a reused nonce and a replayed update (tests); you approve a test campaign ticket from your phone and see it `approved` on the dashboard; Ask round-trip; the 08:00 London digest across the clock change (fixed-clock test); `/pause` sets the kill switch; `/resume` can't turn dry run off | Telegram £0; about 1p per "Ask" answer |
| 4 Outbound wiring + analytics | Test URL → ICP idea tickets with TAM, cost to serve and cost to acquire (fakes); approving one → campaign ticket → 25-contact list built, enriched and verified → Smartlead campaign created paused → events back (fakes; live = Gate A); spend by agent, provider and ticket, per-ICP rates, the three unit costs, manual revenue; every number traced to rows (test) | £0 on fakes. Live costs are outbound's (Gate A: £49.50 mapping budget) |
| 5 Watcher + fixer | A simulated high bounce rate pauses the campaign, opens an incident and a fix ticket with before/after, and messages you; a simulated unknown error escalates with no action; a third fix attempt is refused; the watcher and fixer are refused, in code, from sending, launching campaigns, raising any budget or cap, approving or deciding anything and changing guardrails or kill switches (deny-list at the action layer; per-action, static and architecture tests); a quiet day of 96 watcher ticks makes zero model calls and costs £0 | £0 (cron already runs); pennies per incident explanation, under the watcher's £1/day cap |

**Total new running cost:** effectively £0. It's existing Workers, D1 and cron, Telegram is free, and
the only paid item is a few pence of model calls for "Ask" answers and incident explanations, on the
cost ledger under the global cap.
