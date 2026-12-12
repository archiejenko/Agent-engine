-- Reverses 0042_outbound_allocations (local and test use only).
DROP TRIGGER IF EXISTS allocation_events_no_delete;
DROP TRIGGER IF EXISTS allocation_events_no_update;
DROP INDEX IF EXISTS allocation_events_pair;
DROP TABLE IF EXISTS allocation_events;
DROP INDEX IF EXISTS campaign_allocations_cell;
DROP INDEX IF EXISTS campaign_allocations_business;
DROP TABLE IF EXISTS campaign_allocations;
