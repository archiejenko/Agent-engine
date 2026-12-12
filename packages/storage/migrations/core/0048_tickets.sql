-- Core build Phase 1 (brain/build-reports/core-build-plan.md §4.1, §5): the ticket layer.
-- A ticket is a unit of work Archie would recognise (an idea, a campaign, a task such as an ICP research
-- job, an incident, a fix). Per-company work (tasks, graph runs) hangs underneath a ticket (Phase 2).
-- Tickets do NOT hold their own approvals: approval goes through the one decisions queue (rule 18); a
-- ticket links to the decision that answers it.

CREATE TABLE tickets (
  ticket_id TEXT PRIMARY KEY,
  type TEXT NOT NULL CHECK (type IN ('idea', 'campaign', 'task', 'incident', 'fix')),
  title TEXT NOT NULL CHECK (length(title) BETWEEN 1 AND 200),
  summary TEXT NOT NULL,
  -- Written ONLY through transitionTicket() in packages/infra/src/tickets.ts (a static test enforces it).
  status TEXT NOT NULL DEFAULT 'proposed' CHECK (status IN
    ('proposed', 'awaiting_approval', 'approved', 'in_progress', 'blocked', 'done', 'failed', 'cancelled')),
  priority TEXT NOT NULL DEFAULT 'normal' CHECK (priority IN ('low', 'normal', 'high', 'urgent')),
  parent_ticket_id TEXT REFERENCES tickets (ticket_id),
  -- An agent id from packages/config/src/agents.json (Phase 2), 'archie' or 'system'.
  created_by TEXT NOT NULL,
  assigned_agent TEXT,
  -- What the ticket is about, e.g. 'idea_card:<card_id>', 'opportunity:<id>@<version>', 'breaker_trip:<id>'.
  subject_ref TEXT,
  budget_cap_gbp REAL NOT NULL DEFAULT 0 CHECK (budget_cap_gbp >= 0),
  -- Computed in code from the ticket's type and what it does; never set by an agent.
  requires_approval INTEGER NOT NULL DEFAULT 0 CHECK (requires_approval IN (0, 1)),
  -- The decision that answers it (decisions.id), and which of its options mean approve / cancel. Any
  -- other option sends the ticket back to proposed. A defaulted decision never approves (rule 19).
  decision_id TEXT,
  decision_approve TEXT NOT NULL DEFAULT '[]',
  decision_cancel TEXT NOT NULL DEFAULT '[]',
  approved_at TEXT,
  approval_id TEXT,
  -- Idea tickets: both costs and where each number came from ('real' | 'estimated' | 'assumed', rule 23).
  cost_to_serve_gbp REAL CHECK (cost_to_serve_gbp IS NULL OR cost_to_serve_gbp >= 0),
  cost_to_serve_basis TEXT,
  cost_to_acquire_gbp REAL CHECK (cost_to_acquire_gbp IS NULL OR cost_to_acquire_gbp >= 0),
  cost_to_acquire_basis TEXT,
  -- The graph the owning agent will run, written before execution (Phase 2): json + its hash.
  graph TEXT,
  graph_hash TEXT,
  market TEXT CHECK (market IS NULL OR market IN ('UK', 'US')),
  -- Incidents (Phase 5): dedupe key for an open finding; fix attempts made so far.
  finding_key TEXT,
  fix_attempts INTEGER NOT NULL DEFAULT 0 CHECK (fix_attempts >= 0),
  -- The event id of the last status move: the move's event is written only if this move won (no race).
  last_move TEXT,
  synthetic INTEGER NOT NULL DEFAULT 0 CHECK (synthetic IN (0, 1)),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  closed_at TEXT,
  -- An idea can't go to Archie (or beyond) without both costs and their basis. Also checked in code.
  CHECK (type <> 'idea' OR status IN ('proposed', 'cancelled', 'failed') OR (
    cost_to_serve_gbp IS NOT NULL AND cost_to_acquire_gbp IS NOT NULL
    AND cost_to_serve_basis IN ('real', 'estimated', 'assumed')
    AND cost_to_acquire_basis IN ('real', 'estimated', 'assumed')))
);
CREATE INDEX tickets_status ON tickets (status, type, updated_at);
CREATE INDEX tickets_parent ON tickets (parent_ticket_id);
CREATE INDEX tickets_decision ON tickets (decision_id);
-- One OPEN ticket per subject and type (an idea card has one live ticket across its versions; a card
-- failed and later re-raised with what changed gets a new ticket, the closed one stays as history).
CREATE UNIQUE INDEX tickets_subject_open ON tickets (subject_ref, type)
  WHERE subject_ref IS NOT NULL AND status NOT IN ('done', 'failed', 'cancelled');
CREATE INDEX tickets_subject ON tickets (subject_ref, type, created_at);
CREATE UNIQUE INDEX tickets_open_finding ON tickets (finding_key)
  WHERE finding_key IS NOT NULL AND status NOT IN ('done', 'failed', 'cancelled');

-- Every status change, comment, decision and agent message on a ticket. Append-only.
CREATE TABLE ticket_events (
  seq INTEGER PRIMARY KEY,
  -- Deterministic where it can be, so a replayed step adds nothing (INSERT OR IGNORE).
  event_id TEXT NOT NULL UNIQUE,
  ticket_id TEXT NOT NULL REFERENCES tickets (ticket_id),
  at TEXT NOT NULL,
  actor TEXT NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('created', 'status', 'comment', 'decision', 'agent_message',
    'question', 'answer', 'cost_block', 'fix_action', 'link', 'graph')),
  from_status TEXT,
  to_status TEXT,
  body TEXT NOT NULL DEFAULT '{}',
  synthetic INTEGER NOT NULL DEFAULT 0 CHECK (synthetic IN (0, 1))
);
CREATE INDEX ticket_events_ticket ON ticket_events (ticket_id, seq);
CREATE TRIGGER ticket_events_no_update BEFORE UPDATE ON ticket_events
BEGIN
  SELECT RAISE(ABORT, 'ticket_events is append-only');
END;
CREATE TRIGGER ticket_events_no_delete BEFORE DELETE ON ticket_events
BEGIN
  SELECT RAISE(ABORT, 'ticket_events is append-only');
END;

-- The one decisions queue gains the ticket it answers, the channel it was answered on, and a comment.
ALTER TABLE decisions ADD COLUMN ticket_id TEXT;
ALTER TABLE decisions ADD COLUMN channel TEXT CHECK (channel IS NULL OR channel IN ('dashboard', 'telegram'));
ALTER TABLE decisions ADD COLUMN comment TEXT;
CREATE INDEX decisions_ticket ON decisions (ticket_id);

-- The prompt's "approvals" shape, as a read-only view over decisions (no second source of truth).
CREATE VIEW ticket_approvals AS
  SELECT d.ticket_id, d.id AS decision_id, d.created_at AS requested_at, d.summary AS question,
         d.options, d.chosen_option AS decision, d.decided_at, d.channel, d.comment, d.status
  FROM decisions d
  WHERE d.ticket_id IS NOT NULL;
