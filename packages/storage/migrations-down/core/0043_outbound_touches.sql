-- Reverses 0043_outbound_touches (local and test use only).
DROP INDEX IF EXISTS cost_events_cell;
DROP INDEX IF EXISTS touches_origin;
ALTER TABLE cost_events DROP COLUMN cell_id;
ALTER TABLE cost_events DROP COLUMN origin;
ALTER TABLE inboxes DROP COLUMN health_reason;
ALTER TABLE inboxes DROP COLUMN warmup_day;
ALTER TABLE inboxes DROP COLUMN provider;
ALTER TABLE opportunities DROP COLUMN offer_research_id;
ALTER TABLE opportunities DROP COLUMN offer_id;
ALTER TABLE opportunities DROP COLUMN origin;
ALTER TABLE touches DROP COLUMN lia_ref;
ALTER TABLE touches DROP COLUMN source_ids;
ALTER TABLE touches DROP COLUMN signal_ids;
ALTER TABLE touches DROP COLUMN offer_id;
ALTER TABLE touches DROP COLUMN contact_kind;
ALTER TABLE touches DROP COLUMN origin;
