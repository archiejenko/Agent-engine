# Phase dept-step3 gate report

Generated 2026-12-16T17:39:08.979Z on SYNTHETIC data with fake external systems.

| Criterion | Status | Evidence |
|---|---|---|
| memory + lessons: the spec (step 3) has all nine sections written, marked as a draft until Archie signs it | passed (synthetic) | packages/infra/src/__tests__/dept-memory.test.ts passed |
| memory + lessons: the spec (step 3) memory numbers: 6,000 tokens a run, 2,000 for the facts files, lessons from send and draft cards | passed (synthetic) | packages/infra/src/__tests__/dept-memory.test.ts passed |
| memory + lessons: versioned memory objects every write is a new version; nothing is overwritten | passed (synthetic) | packages/infra/src/__tests__/dept-memory.test.ts passed |
| memory + lessons: versioned memory objects two writers at once both land, as v1 and v2 | passed (synthetic) | packages/infra/src/__tests__/dept-memory.test.ts passed |
| memory + lessons: versioned memory objects refuses paths outside a department or company folder | passed (synthetic) | packages/infra/src/__tests__/dept-memory.test.ts passed |
| memory + lessons: versioned memory objects R2: create-only puts (If-None-Match: *) and paged listing | passed (synthetic) | packages/infra/src/__tests__/dept-memory.test.ts passed |
| memory + lessons: versioned memory objects local files: create-only too, and listed under a folder | passed (synthetic) | packages/infra/src/__tests__/dept-memory.test.ts passed |
| memory + lessons: memory rules a run that touched outside content can't write memory | passed (synthetic) | packages/infra/src/__tests__/dept-memory.test.ts passed |
| memory + lessons: memory rules no lead data: emails and phone numbers are refused in normal writes | passed (synthetic) | packages/infra/src/__tests__/dept-memory.test.ts passed |
| memory + lessons: memory rules instructions.md is Archie's alone, and the facts files stay under their cap | passed (synthetic) | packages/infra/src/__tests__/dept-memory.test.ts passed |
| memory + lessons: memory rules agent writes are labelled agent_written, with who and when | passed (synthetic) | packages/infra/src/__tests__/dept-memory.test.ts passed |
| memory + lessons: memory rules rollback is a new version holding the old text (only Archie) | passed (synthetic) | packages/infra/src/__tests__/dept-memory.test.ts passed |
| memory + lessons: memory rules company/sources.md is generated from the source registry, and rewritten only when it changes | passed (synthetic) | packages/infra/src/__tests__/dept-memory.test.ts passed |
| memory + lessons: lessons a lesson keeps Archie's words verbatim and the index lists it | passed (synthetic) | packages/infra/src/__tests__/dept-memory.test.ts passed |
| memory + lessons: lessons an email or phone number in the reason is removed and labelled, never refused | passed (synthetic) | packages/infra/src/__tests__/dept-memory.test.ts passed |
| memory + lessons: lessons the why and principle come later, as a new agent-written version; Archie's words are unchanged | passed (synthetic) | packages/infra/src/__tests__/dept-memory.test.ts passed |
| memory + lessons: lessons a model answer that isn't {why, principle} writes nothing | passed (synthetic) | packages/infra/src/__tests__/dept-memory.test.ts passed |
| memory + lessons: what a run loads (the 6,000-token budget) facts always; lessons only on a matching topic; newest first | passed (synthetic) | packages/infra/src/__tests__/dept-memory.test.ts passed |
| memory + lessons: what a run loads (the 6,000-token budget) a file that doesn't fit is skipped and named; the total never passes the budget | passed (synthetic) | packages/infra/src/__tests__/dept-memory.test.ts passed |
| memory + lessons: what a run loads (the 6,000-token budget) the task's progress file is loaded when the run names the task | passed (synthetic) | packages/infra/src/__tests__/dept-memory.test.ts passed |
| memory + lessons: Telegram reject-with-reason writes a lesson the next run loads reject → lesson file written → the next run on the same topic loads it (and a run on another topic doesn't) | passed (synthetic) | packages/infra/src/__tests__/dept-memory.test.ts passed |
| memory + lessons: Telegram reject-with-reason writes a lesson the next run loads a second reply to the same prompt is refused; the card is decided once | passed (synthetic) | packages/infra/src/__tests__/dept-memory.test.ts passed |
| memory + lessons: Telegram reject-with-reason writes a lesson the next run loads the reason button appears only on cards a department learns from | passed (synthetic) | packages/infra/src/__tests__/dept-memory.test.ts passed |
| memory + lessons: Telegram reject-with-reason writes a lesson the next run loads if the lesson couldn't be saved at the time, the next memory pass saves it, then distils it | passed (synthetic) | packages/infra/src/__tests__/dept-memory.test.ts passed |
| memory + lessons: Telegram reject-with-reason writes a lesson the next run loads a rejection on a type no department learns from writes no lesson | passed (synthetic) | packages/infra/src/__tests__/dept-memory.test.ts passed |
| department spec: department spec (departments plan PR 1) the outbound spec loads, starts at autonomy 0 and runs the five non-system agents | passed (synthetic) | packages/config/src/departments.test.ts passed |
| department spec: department spec (departments plan PR 1) the hash changes when the spec changes | passed (synthetic) | packages/config/src/departments.test.ts passed |
| department spec: department spec (departments plan PR 1) refuses a spec with no front matter, bad YAML or an unknown key | passed (synthetic) | packages/config/src/departments.test.ts passed |
| department spec: department spec (departments plan PR 1) refuses an autonomy level outside 0-3 and an unbuilt mid-run policy | passed (synthetic) | packages/config/src/departments.test.ts passed |
| department spec: department spec (departments plan PR 1) refuses an unpriced model, a provider mismatch and a cap above the global cap | passed (synthetic) | packages/config/src/departments.test.ts passed |
| department spec: department spec (departments plan PR 1) refuses a system agent, an unknown agent and a folder/name mismatch | passed (synthetic) | packages/config/src/departments.test.ts passed |
| department spec: department spec (departments plan PR 1) refuses missing or reordered sections | passed (synthetic) | packages/config/src/departments.test.ts passed |
| department spec: department spec (departments plan PR 1) every non-system agent belongs to exactly one department | passed (synthetic) | packages/config/src/departments.test.ts passed |
| department spec: department spec (departments plan PR 1) each event kind is handled by one department | passed (synthetic) | packages/config/src/departments.test.ts passed |
| department spec: department spec (departments plan PR 1) schedules take only the two recurrence shapes | passed (synthetic) | packages/config/src/departments.test.ts passed |
| department spec: department spec (departments plan PR 1) step 3: the prose is a draft until Archie signs it, with a date | passed (synthetic) | packages/config/src/departments.test.ts passed |
| department spec: department spec (departments plan PR 1) step 3: memory numbers are checked, and each decision type teaches one department | passed (synthetic) | packages/config/src/departments.test.ts passed |
| inbox (memory_load step): events (departments PR 2) a repeated source id adds one event, not two | passed (synthetic) | packages/infra/src/__tests__/dept-inbox.test.ts passed |
| inbox (memory_load step): events (departments PR 2) five quick events become one run, oldest first | passed (synthetic) | packages/infra/src/__tests__/dept-inbox.test.ts passed |
| inbox (memory_load step): events (departments PR 2) a batch takes at most max_batch events; the rest wait for the next run | passed (synthetic) | packages/infra/src/__tests__/dept-inbox.test.ts passed |
| inbox (memory_load step): events (departments PR 2) while a run is going, a second call doesn't start another (mid-run policy: queue) | passed (synthetic) | packages/infra/src/__tests__/dept-inbox.test.ts passed |
| inbox (memory_load step): events (departments PR 2) a run that throws ends failed; its events are retried, then set aside quietly for the digest | passed (synthetic) | packages/infra/src/__tests__/dept-inbox.test.ts passed |
| inbox (memory_load step): events (departments PR 2) a run whose worker died is noticed by its lease, and its events are retried | passed (synthetic) | packages/infra/src/__tests__/dept-inbox.test.ts passed |
| inbox (memory_load step): events (departments PR 2) an event kind with no handler ends nothing_sent and isn't retried forever | passed (synthetic) | packages/infra/src/__tests__/dept-inbox.test.ts passed |
| inbox (memory_load step): events (departments PR 2) every run is logged with its spec hash and steps; untrusted events mark the run untrusted | passed (synthetic) | packages/infra/src/__tests__/dept-inbox.test.ts passed |
| inbox (memory_load step): events (departments PR 2) the run log is append-only | passed (synthetic) | packages/infra/src/__tests__/dept-inbox.test.ts passed |
| inbox (memory_load step): pure helpers deferred beats sent beats nothing_sent | passed (synthetic) | packages/infra/src/__tests__/dept-inbox.test.ts passed |
| inbox (memory_load step): pure helpers an alarm already set stays, so quick events share one run | passed (synthetic) | packages/infra/src/__tests__/dept-inbox.test.ts passed |
| inbox (memory_load step): pure helpers run errors carry no addresses and stay short | passed (synthetic) | packages/infra/src/__tests__/dept-inbox.test.ts passed |
| inbox (memory_load step): before step 4 the outbound inbox only records (Archie, 2026-12-15) the real handlers touch only the inbox's own tables and memory (read only): no classify, draft, decision or send | passed (synthetic) | packages/infra/src/__tests__/dept-inbox.test.ts passed |
| inbox (memory_load step): before step 4 the outbound inbox only records (Archie, 2026-12-15) the outbound handlers are exactly the inert reply recorder (no timer handler yet) | passed (synthetic) | packages/infra/src/__tests__/dept-inbox.test.ts passed |
| Telegram approvals: T3: night deadlines move to 09:00 London a deadline at 23:30 London (winter) moves to 09:00 the next morning | passed (synthetic) | packages/infra/src/__tests__/core-phase3.test.ts passed |
| Telegram approvals: T3: night deadlines move to 09:00 London a deadline at 02:00 London (summer) moves to 09:00 that morning | passed (synthetic) | packages/infra/src/__tests__/core-phase3.test.ts passed |
| Telegram approvals: T3: night deadlines move to 09:00 London deadlines outside the night are unchanged (21:59 and exactly 07:00) | passed (synthetic) | packages/infra/src/__tests__/core-phase3.test.ts passed |
| Telegram approvals: T3: night deadlines move to 09:00 London across the March clock change (night in GMT, morning in BST) | passed (synthetic) | packages/infra/src/__tests__/core-phase3.test.ts passed |
| Telegram approvals: T3: night deadlines move to 09:00 London across the October clock change (night in BST, morning in GMT) | passed (synthetic) | packages/infra/src/__tests__/core-phase3.test.ts passed |
| Telegram approvals: T3: night deadlines move to 09:00 London a decision whose deadline passed at 03:00 is not defaulted until 09:00 | passed (synthetic) | packages/infra/src/__tests__/core-phase3.test.ts passed |
| Telegram approvals: T1: what Telegram may decide (the policy) every decision type in decisions.json is classified, with valid classes | passed (synthetic) | packages/infra/src/__tests__/core-phase3.test.ts passed |
| Telegram approvals: T1: what Telegram may decide (the policy) an unclassified option is dashboard-only, unless it is the safe default | passed (synthetic) | packages/infra/src/__tests__/core-phase3.test.ts passed |
| Telegram approvals: T1: what Telegram may decide (the policy) going live, tiers, autonomy and every budget raise are dashboard-only | passed (synthetic) | packages/infra/src/__tests__/core-phase3.test.ts passed |
| Telegram approvals: T1: what Telegram may decide (the policy) saying no is allowed at any amount | passed (synthetic) | packages/infra/src/__tests__/core-phase3.test.ts passed |
| Telegram approvals: T1: what Telegram may decide (the policy) a top-up is refused even under £50 | passed (synthetic) | packages/infra/src/__tests__/core-phase3.test.ts passed |
| Telegram approvals: T1: what Telegram may decide (the policy) spend-only approvals are allowed up to £50 and refused above | passed (synthetic) | packages/infra/src/__tests__/core-phase3.test.ts passed |
| Telegram approvals: T1: what Telegram may decide (the policy) a ticket approval counts the ticket's cap, not only the money at stake | passed (synthetic) | packages/infra/src/__tests__/core-phase3.test.ts passed |
| Telegram approvals: T1: what Telegram may decide (the policy) review fix 7: a graph plan counts its own budget, not the estimate on the card | passed (synthetic) | packages/infra/src/__tests__/core-phase3.test.ts passed |
| Telegram approvals: T1: what Telegram may decide (the policy) the first launch of a campaign is dashboard-only | passed (synthetic) | packages/infra/src/__tests__/core-phase3.test.ts passed |
| Telegram approvals: T1: what Telegram may decide (the policy) a later batch of a live campaign is allowed up to £50 and 100 contacts | passed (synthetic) | packages/infra/src/__tests__/core-phase3.test.ts passed |
| Telegram approvals: T1: what Telegram may decide (the policy) a plan mixing a live campaign with a new one is a first launch | passed (synthetic) | packages/infra/src/__tests__/core-phase3.test.ts passed |
| Telegram approvals: T1: what Telegram may decide (the policy) a draft in a live campaign may be approved; a one-off draft may not | passed (synthetic) | packages/infra/src/__tests__/core-phase3.test.ts passed |
| Telegram approvals: T1: what Telegram may decide (the policy) decide() refuses a Telegram answer the policy refuses, and the dashboard can still decide it | passed (synthetic) | packages/infra/src/__tests__/core-phase3.test.ts passed |
| Telegram approvals: T1: what Telegram may decide (the policy) decide() refuses edits from Telegram | passed (synthetic) | packages/infra/src/__tests__/core-phase3.test.ts passed |
| Telegram approvals: the webhook: who may press what approving a ticket from Telegram goes through the one decisions path | passed (synthetic) | packages/infra/src/__tests__/core-phase3.test.ts passed |
| Telegram approvals: the webhook: who may press what a second tap, a replayed update and a reused code do nothing | passed (synthetic) | packages/infra/src/__tests__/core-phase3.test.ts passed |
| Telegram approvals: the webhook: who may press what an unknown or expired code is refused, and the press is still answered | passed (synthetic) | packages/infra/src/__tests__/core-phase3.test.ts passed |
| Telegram approvals: the webhook: who may press what a decision already decided on the dashboard can't be decided again | passed (synthetic) | packages/infra/src/__tests__/core-phase3.test.ts passed |
| Telegram approvals: the webhook: who may press what strangers, other chats and group chats are ignored, never answered | passed (synthetic) | packages/infra/src/__tests__/core-phase3.test.ts passed |
| Telegram approvals: the webhook: who may press what with no chat or user id configured, everything is refused | passed (synthetic) | packages/infra/src/__tests__/core-phase3.test.ts passed |
| Telegram approvals: the webhook: who may press what a card shows only the options Telegram may choose; the rest are dashboard-only | passed (synthetic) | packages/infra/src/__tests__/core-phase3.test.ts passed |
| Telegram approvals: the webhook: who may press what with Telegram switched off, nothing is sent and buttons don't decide | passed (synthetic) | packages/infra/src/__tests__/core-phase3.test.ts passed |
| Telegram approvals: commands /pause turns the global kill switch on | passed (synthetic) | packages/infra/src/__tests__/core-phase3.test.ts passed |
| Telegram approvals: commands /resume un-pauses the queue only: the kill switch and dry run are unchanged | passed (synthetic) | packages/infra/src/__tests__/core-phase3.test.ts passed |
| Telegram approvals: commands /test opens one £0 test ticket whose card Telegram may approve | passed (synthetic) | packages/infra/src/__tests__/core-phase3.test.ts passed |
| Telegram approvals: commands /status, /pending, /spend and /help answer without changing anything | passed (synthetic) | packages/infra/src/__tests__/core-phase3.test.ts passed |
| Telegram approvals: the sender: cards, alerts, digest, quiet hours, rate limits sends each new card once, however often the cron runs | passed (synthetic) | packages/infra/src/__tests__/core-phase3.test.ts passed |
| Telegram approvals: the sender: cards, alerts, digest, quiet hours, rate limits at night cards are silent, urgent alerts still make a sound | passed (synthetic) | packages/infra/src/__tests__/core-phase3.test.ts passed |
| Telegram approvals: the sender: cards, alerts, digest, quiet hours, rate limits in the day, everything makes a sound | passed (synthetic) | packages/infra/src/__tests__/core-phase3.test.ts passed |
| Telegram approvals: the sender: cards, alerts, digest, quiet hours, rate limits the digest goes once per London date at 08:00, on both sides of the clock change | passed (synthetic) | packages/infra/src/__tests__/core-phase3.test.ts passed |
| Telegram approvals: the sender: cards, alerts, digest, quiet hours, rate limits inbox events set aside yesterday appear in the digest only: count, event ids, last error | passed (synthetic) | packages/infra/src/__tests__/core-phase3.test.ts passed |
| Telegram approvals: the sender: cards, alerts, digest, quiet hours, rate limits at most one message a second and 20 a tick | passed (synthetic) | packages/infra/src/__tests__/core-phase3.test.ts passed |
| Telegram approvals: the sender: cards, alerts, digest, quiet hours, rate limits a 429 stops the tick and waits Telegram's retry_after | passed (synthetic) | packages/infra/src/__tests__/core-phase3.test.ts passed |
| Telegram approvals: the sender: cards, alerts, digest, quiet hours, rate limits a card decided on the dashboard loses its buttons on the next tick | passed (synthetic) | packages/infra/src/__tests__/core-phase3.test.ts passed |
| Telegram approvals: formatting and personal details escapes HTML and removes emails and phone numbers | passed (synthetic) | packages/infra/src/__tests__/core-phase3.test.ts passed |
| Telegram approvals: formatting and personal details a card never carries an email address, and stays under Telegram's limit | passed (synthetic) | packages/infra/src/__tests__/core-phase3.test.ts passed |
| Telegram approvals: formatting and personal details cutting never leaves a tag open | passed (synthetic) | packages/infra/src/__tests__/core-phase3.test.ts passed |
| Telegram approvals: the Bot API port never puts the token in an error, even when Telegram's text includes it | passed (synthetic) | packages/infra/src/__tests__/core-phase3.test.ts passed |
| Telegram approvals: the Bot API port retries a server error with backoff and sits out a short 429 | passed (synthetic) | packages/infra/src/__tests__/core-phase3.test.ts passed |
| Telegram approvals: the Bot API port a long 429 goes back to the caller (which stops the tick) | passed (synthetic) | packages/infra/src/__tests__/core-phase3.test.ts passed |
| Telegram approvals: the Bot API port a planted token never reaches the database through a failed send | passed (synthetic) | packages/infra/src/__tests__/core-phase3.test.ts passed |
| Telegram approvals: Ask a reply becomes a question on the ticket and gets a metered answer, stamped with ticket and agent | passed (synthetic) | packages/infra/src/__tests__/core-phase3.test.ts passed |
| Telegram approvals: Ask with no room in the ticket's budget: 'can't answer: budget', nothing is spent, queue runs on | passed (synthetic) | packages/infra/src/__tests__/core-phase3.test.ts passed |
| Telegram approvals: Ask with no room in the global cap: 'can't answer: budget', nothing is spent, and the full shared cap pauses the queue (guardrail 6) | passed (synthetic) | packages/infra/src/__tests__/core-phase3.test.ts passed |
| Telegram approvals: follow-up 3: a rolling 24-hour cap on what Telegram approves (£100, assumed) the cap is config, £100 over 24 hours, and labelled assumed (rule 23) | passed (synthetic) | packages/infra/src/__tests__/core-phase3.test.ts passed |
| Telegram approvals: follow-up 3: a rolling 24-hour cap on what Telegram approves (£100, assumed) approvals add up; the one that would pass £100 goes to the dashboard, and saying no still works | passed (synthetic) | packages/infra/src/__tests__/core-phase3.test.ts passed |
| Telegram approvals: follow-up 3: a rolling 24-hour cap on what Telegram approves (£100, assumed) the dashboard is never capped by it | passed (synthetic) | packages/infra/src/__tests__/core-phase3.test.ts passed |
| Telegram approvals: follow-up 3: a rolling 24-hour cap on what Telegram approves (£100, assumed) it is rolling: an approval drops out after 24 hours, not at midnight | passed (synthetic) | packages/infra/src/__tests__/core-phase3.test.ts passed |
| Telegram approvals: follow-up 3: a rolling 24-hour cap on what Telegram approves (£100, assumed) two approvals at the same moment can't both squeeze under the cap (one statement, compare-and-set) | passed (synthetic) | packages/infra/src/__tests__/core-phase3.test.ts passed |
| Telegram approvals: follow-up 3: a rolling 24-hour cap on what Telegram approves (£100, assumed) an approval that loses the race to another decider doesn't count against the cap | passed (synthetic) | packages/infra/src/__tests__/core-phase3.test.ts passed |
| Telegram approvals: follow-up 3: a rolling 24-hour cap on what Telegram approves (£100, assumed) a button pressed after the cap is reached is refused with the reason; the card offers no approve after it | passed (synthetic) | packages/infra/src/__tests__/core-phase3.test.ts passed |
| Telegram approvals: follow-up 3: a rolling 24-hour cap on what Telegram approves (£100, assumed) /spend shows the rolling total | passed (synthetic) | packages/infra/src/__tests__/core-phase3.test.ts passed |
| architecture: architecture: database access only through the Storage interface finds source files to check | passed (synthetic) | tests/architecture.test.ts passed |
| architecture: architecture: database access only through the Storage interface no better-sqlite3 outside storage and composition roots | passed (synthetic) | tests/architecture.test.ts passed |
| architecture: architecture: database access only through the Storage interface no D1Database outside storage and composition roots | passed (synthetic) | tests/architecture.test.ts passed |
| architecture: architecture: database access only through the Storage interface no storage adapters outside storage and composition roots | passed (synthetic) | tests/architecture.test.ts passed |
| architecture: architecture: database access only through the Storage interface no createD1Storage / d1Driver outside storage and composition roots | passed (synthetic) | tests/architecture.test.ts passed |
| architecture: architecture: database access only through the Storage interface the Worker-safe storage entry does not pull in Node-only modules | passed (synthetic) | tests/architecture.test.ts passed |
| architecture: v2 rule 14: agents can't change the safety layer agent-facing code never writes kill switches, caps, tiers, autonomy or approvals | passed (synthetic) | tests/architecture.test.ts passed |
| architecture: v2 rule 14: agents can't change the safety layer owner approvals are created only by the decisions path (v3 rule 18) | passed (synthetic) | tests/architecture.test.ts passed |
| architecture: v3 rule 23: assumed numbers stay assumed scoring, targeting and learning code never reads the seeded ideas sheet or hypotheses | passed (synthetic) | tests/architecture.test.ts passed |
| architecture: v3 rule 23: assumed numbers stay assumed no SQL outside the hypotheses store touches the hypotheses tables | passed (synthetic) | tests/architecture.test.ts passed |
| architecture: v3 rule 20: keys are write-only and read in one place only packages/infra/src/keys.ts calls KeyStore.reveal (the tool registry's injection point) | passed (synthetic) | tests/architecture.test.ts passed |
| architecture: v3 rule 20: keys are write-only and read in one place Worker code never reads a catalogue key straight from its environment | passed (synthetic) | tests/architecture.test.ts passed |
| architecture: v3 rule 20: keys are write-only and read in one place the key registry table has no value column | passed (synthetic) | tests/architecture.test.ts passed |
| architecture: planner eval isolation (rule 13: the proposer never grades itself) the planner's code can't read or write the eval set | passed (synthetic) | tests/architecture.test.ts passed |
| architecture: v4 Phase 2: the guardrail layer is deterministic and separate from the agents guardrail code never reaches a model or the agent layer | passed (synthetic) | tests/architecture.test.ts passed |
| architecture: v4 Phase 2: the guardrail layer is deterministic and separate from the agents agent-facing code never writes guardrail state (inbox limits, packs, breaker trips, source health) | passed (synthetic) | tests/architecture.test.ts passed |
| architecture: CODEOWNERS covers the safety layer (rule 14) every safety path has an owner | passed (synthetic) | tests/architecture.test.ts passed |
| architecture: integrations: no tool is ever taken from a server's own list (I1) only the MCP adapter reads a server's tool list, and only to read one pinned schema | passed (synthetic) | tests/architecture.test.ts passed |
| architecture: integrations: no tool is ever taken from a server's own list (I1) integration tools are registered in one place, from integrations.json | passed (synthetic) | tests/architecture.test.ts passed |
| architecture: v4 Phase 4: one suppression function (Archie, 2026-12-02) no code outside suppress() writes the suppression list directly | passed (synthetic) | tests/architecture.test.ts passed |
| architecture: v4 Phase 4: one suppression function (Archie, 2026-12-02) every surface that suppresses gets the one function (reply handling, letters, webhooks, dashboard) | passed (synthetic) | tests/architecture.test.ts passed |
| architecture: v4 sales linked to opportunities (Archie's precondition for distribute) no code writes a payment except through recordPayment / recordSale | passed (synthetic) | tests/architecture.test.ts passed |
| architecture: v4 sales linked to opportunities (Archie's precondition for distribute) every payment entry point records through it (claim checkout, renewal, refund, products, x402) | passed (synthetic) | tests/architecture.test.ts passed |
| architecture: v4 sales linked to opportunities (Archie's precondition for distribute) the lifecycle's money comes from linked sales, never the opportunity row | passed (synthetic) | tests/architecture.test.ts passed |
| architecture: outbound Phase 3: no lead is touched outside an approved campaign (PLAN-outbound.md §7) allocations are created only from Archie's approved plan (infra/outbound-plan.ts) | passed (synthetic) | tests/architecture.test.ts passed |
| architecture: outbound Phase 3: no lead is touched outside an approved campaign (PLAN-outbound.md §7) allocation state moves only in send@1, the plan path, the pull queue and the test helper | passed (synthetic) | tests/architecture.test.ts passed |
| architecture: outbound Phase 3: no lead is touched outside an approved campaign (PLAN-outbound.md §7) the test allocation and plan-seeding helpers are used only by tests, gates and evals | passed (synthetic) | tests/architecture.test.ts passed |
| architecture: outbound Phase 3: no lead is touched outside an approved campaign (PLAN-outbound.md §7) no SQL outside the storage package writes campaign_allocations | passed (synthetic) | tests/architecture.test.ts passed |
| architecture: outbound Phase 3: no lead is touched outside an approved campaign (PLAN-outbound.md §7) every entry point checks the gate (registry, runner, graph entry, send@1, touch start) | passed (synthetic) | tests/architecture.test.ts passed |
| architecture: outbound Phase 4: the three origins (PLAN-outbound.md §4) only icp_research and list_build call the Gemini port (decision D3) | passed (synthetic) | tests/architecture.test.ts passed |
| architecture: outbound Phase 4: the three origins (PLAN-outbound.md §4) the grounded nodes hold no registry tool: they can read, never act | passed (synthetic) | tests/architecture.test.ts passed |
| architecture: outbound Phase 4: the three origins (PLAN-outbound.md §4) research is queued only by Archie's recorded answer (infra/decisions.ts) or run by the node itself | passed (synthetic) | tests/architecture.test.ts passed |
| architecture: outbound Phase 4: the three origins (PLAN-outbound.md §4) origin rows are written only by the shared resolver, the mapper and the signal cross-feed | passed (synthetic) | tests/architecture.test.ts passed |
| architecture: outbound Phase 5: send rules, contacts and reports (PLAN-outbound.md §8–§10) the send-rule nodes never call a model (deterministic, rule 4) | passed (synthetic) | tests/architecture.test.ts passed |
| architecture: outbound Phase 5: send rules, contacts and reports (PLAN-outbound.md §8–§10) only contacts_find, verify_email and report get the tools env; the registry says so | passed (synthetic) | tests/architecture.test.ts passed |
| architecture: outbound Phase 5: send rules, contacts and reports (PLAN-outbound.md §8–§10) report checks the gate, then verify, then the comply pre-check, before it reads a page | passed (synthetic) | tests/architecture.test.ts passed |
| architecture: outbound Phase 5: send rules, contacts and reports (PLAN-outbound.md §8–§10) every per-business paid tool is capped and needs an allocation | passed (synthetic) | tests/architecture.test.ts passed |
| architecture: outbound Phase 5: send rules, contacts and reports (PLAN-outbound.md §8–§10) a catch-all or unknown address is never sendable (code, not config) | passed (synthetic) | tests/architecture.test.ts passed |
| architecture: outbound Phase 6: send and reply (PLAN-outbound.md §9) send@1 refuses a named-person touch without an LIA before the gate or any call | passed (synthetic) | tests/architecture.test.ts passed |
| architecture: outbound Phase 6: send and reply (PLAN-outbound.md §9) the reply agent and customer code never send or spend: no registry call, no send tool | passed (synthetic) | tests/architecture.test.ts passed |
| architecture: outbound Phase 6: send and reply (PLAN-outbound.md §9) a pricing question is checked before the answer model is called | passed (synthetic) | tests/architecture.test.ts passed |
| architecture: outbound Phase 6: send and reply (PLAN-outbound.md §9) an answer is all-or-nothing: every sentence goes through checkSentence | passed (synthetic) | tests/architecture.test.ts passed |
| architecture: outbound Phase 6: send and reply (PLAN-outbound.md §9) send capacity uses the sender's own inbox rule (one rule, not two) | passed (synthetic) | tests/architecture.test.ts passed |
| architecture: outbound Phase 6: send and reply (PLAN-outbound.md §9) every suppression holds the waiting lead (the one suppression function calls holdSuppressed) | passed (synthetic) | tests/architecture.test.ts passed |
| architecture: outbound Phase 6: send and reply (PLAN-outbound.md §9) cross-sells are logged only through recordCrossSell (which checks the 60-day window) | passed (synthetic) | tests/architecture.test.ts passed |
| architecture: outbound Phase 7: the cockpit (PLAN-outbound.md §11 Phase 7) the cockpit routes only read: no POST, PUT, PATCH or DELETE (cards resolve only via /decide) | passed (synthetic) | tests/architecture.test.ts passed |
| architecture: outbound Phase 7: the cockpit (PLAN-outbound.md §11 Phase 7) the cockpit figures never call a model, a tool or move an allocation | passed (synthetic) | tests/architecture.test.ts passed |
| architecture: outbound Phase 7: the cockpit (PLAN-outbound.md §11 Phase 7) the dashboard's new screens answer nothing: no decide call, they link to Needs you | passed (synthetic) | tests/architecture.test.ts passed |
| architecture: outbound Phase 7: the cockpit (PLAN-outbound.md §11 Phase 7) a held card's answer moves allocations only in the plan module (the allocation allowlist) | passed (synthetic) | tests/architecture.test.ts passed |
| architecture: outbound Phase 7: the cockpit (PLAN-outbound.md §11 Phase 7) the holdout never reaches a cockpit view: every cockpit touch query excludes it | passed (synthetic) | tests/architecture.test.ts passed |
| architecture: outbound D10/D11: business-controlled domains, letters and the named switch (2026-12-07) the domain rule, the named switch and the letter node never call a model | passed (synthetic) | tests/architecture.test.ts passed |
| architecture: outbound D10/D11: business-controlled domains, letters and the named switch (2026-12-07) a letter goes out only through prepare_letter, behind the allocation gate | passed (synthetic) | tests/architecture.test.ts passed |
| architecture: outbound D10/D11: business-controlled domains, letters and the named switch (2026-12-07) send_email re-reads the business-controlled domains and the named switch itself (never trusts the caller) | passed (synthetic) | tests/architecture.test.ts passed |
| architecture: browser tests are capped, never retried (Archie, 2026-12-07) every test file that starts a browser is in the capped browser project | passed (synthetic) | tests/architecture.test.ts passed |
| architecture: browser tests are capped, never retried (Archie, 2026-12-07) the browser project runs one file at a time, after the rest, and nothing is retried | passed (synthetic) | tests/architecture.test.ts passed |
| architecture: tickets move only through the state machine only infra/tickets.ts calls applyTransition | passed (synthetic) | tests/architecture.test.ts passed |
| architecture: tickets move only through the state machine no SQL outside storage/tickets.ts writes tickets.status | passed (synthetic) | tests/architecture.test.ts passed |
| architecture: spend: one gateway for every model and paid call (review fix 1+2) real model and paid clients are built only in the composition files that hand them to the gateway or the tool registry | passed (synthetic) | tests/architecture.test.ts passed |
| architecture: spend: one gateway for every model and paid call (review fix 1+2) websiteExtractorModels has no runtime caller | passed (synthetic) | tests/architecture.test.ts passed |
| architecture: spend: one gateway for every model and paid call (review fix 1+2) only the gateway meters or guards a model (no metered-but-unguarded path) | passed (synthetic) | tests/architecture.test.ts passed |
| architecture: spend: one gateway for every model and paid call (review fix 1+2) the service, the runner and the Gemini jobs wrap their model in the gateway; nothing runs unreserved | passed (synthetic) | tests/architecture.test.ts passed |
| architecture: spend: one gateway for every model and paid call (review fix 1+2) only model-jobs.ts submits Batch API work (each item is held before it goes) | passed (synthetic) | tests/architecture.test.ts passed |
| architecture: spend: one gateway for every model and paid call (review fix 1+2) every file that calls a model's complete() is on the reviewed list (each takes a gateway model) | passed (synthetic) | tests/architecture.test.ts passed |
| architecture: review fix 5: the acting user comes from the verified Access token only no code reads the cf-access-authenticated-user-email header | passed (synthetic) | tests/architecture.test.ts passed |
| architecture: review fix 5: the acting user comes from the verified Access token only accessEmail is set in one place: requireAccess, after checking the owner's email | passed (synthetic) | tests/architecture.test.ts passed |

Synthetic data on a scratch database, fakes only, dry-run. Nothing external happened.
Each line is one test.
