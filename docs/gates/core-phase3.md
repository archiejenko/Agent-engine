# Phase core-phase3 gate report

Generated 2026-12-13T15:40:36.604Z on SYNTHETIC data with fake external systems.

| Criterion | Status | Evidence |
|---|---|---|
| End to end: approving a test campaign ticket from a Telegram update marks it approved on the dashboard API, through the one decisions path, and removes the card's buttons | passed (synthetic) | webhook 200; GET /api/tickets/:id → ticket approved, decision decided via telegram, owner approval recorded; buttons replaced: Decided by archie (telegram) on telegram: Approve · Sun 13 D |
| Webhook refusals change nothing: missing or wrong secret (401), a stranger, another chat, a group chat, a replayed update, an unknown, reused or expired code | passed (synthetic) | secret: 401/401; outcomes: ignored:stranger, ignored:stranger, ignored:stranger, refused:code, refused:code, refused:code; replay answered 200 as a duplicate; the other decision is still open; owner approvals in total: 1 |
| T1 policy: every decision type classified; no is always allowed; spends up to £50; first launches, top-ups (even £5), tiers and autonomy dashboard-only; later batches of a live campaign up to £50 and 100 contacts | passed (synthetic) | unclassified types: 0; £50 spend true, £51 false; "keep blocked" at £5000 true; £5 top-up false; tiers/autonomy/budgets dashboard-only true; first launch false; later batch 100 contacts £50 true, 101 contacts false, £51 false |
| Ask: prompt → reply → question on the ticket → one metered answer, stamped with the ticket and agent | passed (synthetic) | answer: answered; ticket events created, link, status, question, answer; cost row ticket matches, agent researcher, £0.0012 |
| /pause turns the kill switch on; /resume un-pauses only the queue (sending and dry run unchanged) | passed (synthetic) | after /resume: queue paused false, kill switch true; after /pause: kill switch true |
| The digest goes once per London date at 08:00, on both sides of the clock change, with a cron every 5 minutes | passed (synthetic) | BST 07:55/08:00/08:05 London and GMT 07:55/08:00/08:05 London → sent false, true, false, false, true, false |
| Rate limits: at most 1 message a second and 20 a tick; a 429 stops the tick and waits retry_after | passed (synthetic) | 25 alerts → 20 sent this tick (per_tick), 19 waits of ≥ 1 s; next tick on a 429 → rate_limited |
| Formatting: HTML escaped, under Telegram's 4,096 limit, no email addresses; the bot token never reaches a database row | passed (synthetic) | card 3484 characters (limit 3500); planted email removed: true; planted token in stored errors: false |
| T3: a deadline that falls between 22:00 and 07:00 London moves to 09:00 London; nothing defaults in the night | passed (synthetic) | 23:30 GMT → 2026-12-15T09:00:00.000Z; 23:30 the night the clocks go forward → 2026-03-29T08:00:00.000Z; 23:30 BST the night they go back → 2026-10-25T09:00:00.000Z; 21:00 unchanged → 2026-12-14T21:00:00.000Z; a 03:00 deadline: defaulted at 05:00 0, at 09:00 1 |
| Migration 0050 runs up, down and up again | passed (synthetic) | up/down/up schema identical: true |

Synthetic data on a scratch database, fakes only, dry-run. Nothing external happened.
Telegram: the fake client only. The real bot is created and connected by Archie (docs/runbooks/telegram.md).
