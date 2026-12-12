-- Reverses 0048_tickets (local and test use only).
DROP VIEW IF EXISTS ticket_approvals;
DROP INDEX IF EXISTS decisions_ticket;
ALTER TABLE decisions DROP COLUMN comment;
ALTER TABLE decisions DROP COLUMN channel;
ALTER TABLE decisions DROP COLUMN ticket_id;
DROP TRIGGER IF EXISTS ticket_events_no_delete;
DROP TRIGGER IF EXISTS ticket_events_no_update;
DROP TABLE IF EXISTS ticket_events;
DROP TABLE IF EXISTS tickets;
