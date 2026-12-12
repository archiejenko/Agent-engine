# Phase core-phase1 gate report

Generated 2026-12-12T20:15:26.357Z on SYNTHETIC data with fake external systems.

| Criterion | Status | Evidence |
|---|---|---|
| Ticket state machine: only the allowed moves happen; every other move is refused | passed (synthetic) | 16 allowed moves of 64 (proposed→awaiting_approval, proposed→approved, proposed→cancelled, awaiting_approval→proposed, awaiting_approval→approved, awaiting_approval→cancelled, approved→in_progress, approved→cancelled, in_progress→blocked, in_progress→done, in_progress→failed, in_progress→cancelled, blocked→awaiting_approval, blocked→in_progress, blocked→failed, blocked→cancelled); proposed→done and proposed→in_progress refused; all 64 pairs run against the database in packages/infra/src/__tests__/tickets.test.ts |
| Approval is one decision in the existing queue; Archie's answer moves the ticket and is recorded as an owner approval | passed (synthetic) | ticket approved, approval recorded, decision linked to ticket true, channel dashboard |
| A defaulted decision never approves (rule 19); a made-up approval is refused | passed (synthetic) | defaulted → proposed (no approval id); forged approval → not_approved |
| An idea can't go to approval without cost to serve and cost to acquire, each labelled | passed (synthetic) | bare idea → missing_costs; the database also refuses an idea past proposed without both costs (CHECK) |
| Idea cards have tickets: one per raised card, waiting on the card's own decision; the Ideas feed reads tickets | passed (synthetic) | 3 tickets for 3 cards; 0 extra decisions; feed shows 3 cards, each with its ticket |
| Migration 0048 runs up, down and up again; the ticket event log is append-only | passed (synthetic) | up/down/up schema identical: true; replaying an event id is ignored (INSERT OR IGNORE), UPDATE/DELETE refused by triggers on SQLite and Miniflare D1 (storage suite) |

Synthetic data on a scratch database, fakes only, dry-run. Nothing external happened.
