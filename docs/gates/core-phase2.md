# Phase core-phase2 gate report

Generated 2026-12-13T00:32:21.667Z on SYNTHETIC data with fake external systems.

| Criterion | Status | Evidence |
|---|---|---|
| Every task belongs to a ticket: work with no ticket is refused, in code and by the database | passed (synthetic) | createTask for an unrouted ref → no_ticket; a raw task row with no ticket → "a task needs a ticket" |
| Tickets stay at the level Archie recognises: one campaign's per-company tasks share one ticket | passed (synthetic) | 5 parallel tasks → 1 ticket (campaign:gate-camp, in_progress, cap £100 assumed) |
| An approved ticket runs a graph end to end; the run and every cost say which ticket, agent and provider | passed (synthetic) | task awaiting_approval; graph run waiting (ticket linked, agent campaign_manager); 6 cost events, providers: internal, cloudflare, fake |
| The graph is pinned to its ticket (hash + node → agent); the same version with another hash is refused | passed (synthetic) | pb-sme-outreach@2 pinned with hash 1c026de110d3…, 9 nodes; a different hash → graph_changed |
| A failed run keeps its error, with anything key-shaped scrubbed | passed (synthetic) | run failed; stored error: "draft: provider said 401: key [redacted] rejected" |
| A ticket's cap refuses the call before it runs, blocks the ticket and asks Archie once; the safe default keeps it blocked; only Archie's top-up resumes it | passed (synthetic) | calls: ok | budget ticket:tk_5552a63d-d0b5-4564-975e-f37fddb47f4f full | budget ticket:tk_5552a63d-d0b5-4564-975e-f37fddb47f4f full; ticket blocked, 1 ticket_budget decision, queue paused: false; after default: blocked at £0.15; after Archie's top-up: in_progress at £1.15, next call ok; provider calls 2 |
| The global daily cap is the ceiling: no tier, agent or ticket cap gets past it, and a model call holds its worst case before it runs | passed (synthetic) | scopes on every reservation: task, playbook, global, ticket, agent; global £0.05 with S3 tier and £20 agent cap → "budget global:2026-12-13 full"; refused model hold → model called 0 times |
| Migration 0049 runs up, down and up again | passed (synthetic) | up/down/up schema identical: true |

Synthetic data on a scratch database, fakes only, dry-run. Nothing external happened.
