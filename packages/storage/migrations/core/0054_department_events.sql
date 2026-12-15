-- Departments plan (brain/build-reports/departments-plan.md), PR 2: the per-department event inbox.
-- Every trigger (a Smartlead reply, a Telegram callback, a due timer…) writes ONE row here; nothing calls an
-- agent directly. The department's inbox (one Durable Object per department) claims pending rows in
-- batches and runs them, one run at a time per department.
-- Not "tickets": that name is Archie-level work items (core 0048). An event links to a ticket if one applies.
CREATE TABLE events (
  event_id TEXT PRIMARY KEY,
  department TEXT NOT NULL,
  -- Where it came from, and the id the source gave it (Smartlead webhook id, Telegram update_id,
  -- timer_id:due_at…). The pair is unique, so a repeated delivery adds nothing.
  source TEXT NOT NULL CHECK (source IN ('smartlead', 'telegram', 'timer', 'exa', 'cron', 'dashboard')),
  source_id TEXT NOT NULL,
  kind TEXT NOT NULL,
  -- Pointers, not copies: e.g. {"webhook_event_id": "..."}. Untrusted bodies stay where they already are.
  payload TEXT NOT NULL DEFAULT '{}',
  -- 1 when the event carries outside content (an email reply): its run gets read-only memory.
  untrusted INTEGER NOT NULL CHECK (untrusted IN (0, 1)),
  ticket_id TEXT,
  status TEXT NOT NULL DEFAULT 'pending'
    CHECK (status IN ('pending', 'claimed', 'done', 'deferred', 'failed')),
  run_id TEXT,
  attempts INTEGER NOT NULL DEFAULT 0 CHECK (attempts >= 0),
  received_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  synthetic INTEGER NOT NULL DEFAULT 0 CHECK (synthetic IN (0, 1)),
  UNIQUE (source, source_id)
);
CREATE INDEX events_pending ON events (department, status, received_at);
CREATE INDEX events_run ON events (run_id);

-- One row per department run: which events it took, which spec it ran under, and how it ended. Every run
-- ends in exactly one of sent | nothing_sent | deferred (or failed, then its events are retried).
-- The minimal session log; step 6 extends it, it isn't rebuilt.
CREATE TABLE dept_runs (
  run_id TEXT PRIMARY KEY,
  department TEXT NOT NULL,
  event_ids TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('running', 'sent', 'nothing_sent', 'deferred', 'failed')),
  spec_hash TEXT NOT NULL,
  started_at TEXT NOT NULL,
  ended_at TEXT,
  -- Scrubbed of keys in code; never raw fetched text.
  error TEXT,
  synthetic INTEGER NOT NULL DEFAULT 0 CHECK (synthetic IN (0, 1))
);
CREATE INDEX dept_runs_department ON dept_runs (department, started_at);

-- Each step of a run, in order. Append-only.
CREATE TABLE dept_run_steps (
  run_id TEXT NOT NULL,
  seq INTEGER NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('event', 'memory_load', 'model', 'tool', 'policy', 'result')),
  ref TEXT,
  body TEXT NOT NULL DEFAULT '{}',
  at TEXT NOT NULL,
  PRIMARY KEY (run_id, seq)
) WITHOUT ROWID;
CREATE TRIGGER dept_run_steps_no_update BEFORE UPDATE ON dept_run_steps
BEGIN
  SELECT RAISE(ABORT, 'dept_run_steps is append-only');
END;
CREATE TRIGGER dept_run_steps_no_delete BEFORE DELETE ON dept_run_steps
BEGIN
  SELECT RAISE(ABORT, 'dept_run_steps is append-only');
END;
