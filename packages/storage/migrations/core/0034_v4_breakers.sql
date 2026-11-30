-- v4 Phase 2 (PLAN.md §6.3): circuit-breaker trips. A trip pauses what it names (an opportunity's sends, an
-- inbox, a source) and opens one decision for Archie whose safe default is "stay paused". Written only by the
-- guardrail layer; resolving one is Archie's decision (rule 14).
CREATE TABLE breaker_trips (
  trip_id TEXT PRIMARY KEY,
  kind TEXT NOT NULL CHECK (kind IN ('bounce_spike', 'complaint_rate', 'opt_out_spike', 'spend_overrun', 'schema_drift', 'verifier_collapse', 'inbox_daily_limit')),
  opportunity_id TEXT,
  inbox_id TEXT,
  source_id TEXT,
  domain TEXT,
  evidence TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'resolved')),
  decision_id TEXT,
  synthetic INTEGER NOT NULL DEFAULT 0,
  tripped_at TEXT NOT NULL,
  resolved_at TEXT
);
CREATE INDEX breaker_trips_open ON breaker_trips (status, kind);
