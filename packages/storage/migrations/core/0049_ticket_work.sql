-- Core build Phase 2 (core-build-plan.md §4.2): every piece of work hangs off a ticket, and every cost
-- says which ticket, which named agent and which provider it was for.

-- Tasks: the ticket the work belongs to. Rows from before this migration keep NULL (they predate
-- tickets); every NEW task must name one (the trigger below), so createTask without a ticket fails.
ALTER TABLE tasks ADD COLUMN ticket_id TEXT REFERENCES tickets (ticket_id);
CREATE INDEX tasks_ticket ON tasks (ticket_id);
CREATE TRIGGER tasks_need_ticket BEFORE INSERT ON tasks
WHEN NEW.ticket_id IS NULL
BEGIN
  SELECT RAISE(ABORT, 'a task needs a ticket');
END;

-- Graph runs: the ticket and agent that ran them, and the last error (scrubbed of keys in code).
ALTER TABLE graph_runs ADD COLUMN ticket_id TEXT;
ALTER TABLE graph_runs ADD COLUMN agent TEXT;
ALTER TABLE graph_runs ADD COLUMN error TEXT;
CREATE INDEX graph_runs_ticket ON graph_runs (ticket_id);

-- Cost events: stamped by the meter and the tool registry at call time (append-only, as before).
ALTER TABLE cost_events ADD COLUMN ticket_id TEXT;
ALTER TABLE cost_events ADD COLUMN agent TEXT;
ALTER TABLE cost_events ADD COLUMN provider TEXT;
CREATE INDEX cost_events_ticket ON cost_events (ticket_id, at);
CREATE INDEX cost_events_agent ON cost_events (agent, at);

-- What each ticket has really spent (live, not synthetic, not dry run).
CREATE VIEW ticket_spend AS
SELECT ticket_id, SUM(amount_gbp) AS spent_gbp, COUNT(*) AS events, MAX(at) AS last_at
FROM cost_events
WHERE ticket_id IS NOT NULL AND synthetic = 0 AND dry_run = 0 AND mode = 'live'
GROUP BY ticket_id;
