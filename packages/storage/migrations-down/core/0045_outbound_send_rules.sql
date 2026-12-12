-- Reverses 0045_outbound_send_rules (local and test use only).
DROP TABLE IF EXISTS outbound_reports;
DROP INDEX IF EXISTS cost_events_business;
ALTER TABLE cost_events DROP COLUMN business_id;
