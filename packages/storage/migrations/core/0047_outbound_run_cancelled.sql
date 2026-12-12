-- Archie, 2026-12-09: "End Phase 8" cancels any mapping job still in flight. A cancelled run keeps what it
-- recorded (rows, cost, members) and is never resumed: switching market_map back on doesn't pick it up.
-- Adds 'cancelled' to market_cell_runs.status. SQLite can't alter a CHECK, so the table is rebuilt through a
-- copy (no foreign key points at it; the index is recreated); every row is kept.
CREATE TABLE market_cell_runs_copy (
  run_id TEXT NOT NULL,
  cell_id TEXT NOT NULL,
  provider_job_id TEXT,
  effect_key TEXT,
  status TEXT NOT NULL,
  rows INTEGER NOT NULL,
  with_email INTEGER NOT NULL,
  max_cost_gbp REAL NOT NULL,
  cost_gbp REAL NOT NULL,
  data_hash TEXT,
  error TEXT,
  synthetic INTEGER NOT NULL,
  started_at TEXT NOT NULL,
  finished_at TEXT
);
INSERT INTO market_cell_runs_copy (run_id, cell_id, provider_job_id, effect_key, status, rows, with_email, max_cost_gbp, cost_gbp, data_hash, error, synthetic, started_at, finished_at) SELECT run_id, cell_id, provider_job_id, effect_key, status, rows, with_email, max_cost_gbp, cost_gbp, data_hash, error, synthetic, started_at, finished_at FROM market_cell_runs;
DROP INDEX market_cell_runs_cell;
DROP TABLE market_cell_runs;
CREATE TABLE market_cell_runs (
  run_id TEXT NOT NULL,
  cell_id TEXT NOT NULL REFERENCES market_cells (cell_id),
  provider_job_id TEXT,
  effect_key TEXT,
  status TEXT NOT NULL CHECK (status IN ('validated', 'started', 'polling', 'done', 'failed', 'over_budget', 'cancelled')),
  rows INTEGER NOT NULL DEFAULT 0,
  with_email INTEGER NOT NULL DEFAULT 0,
  max_cost_gbp REAL NOT NULL CHECK (max_cost_gbp > 0),
  cost_gbp REAL NOT NULL DEFAULT 0 CHECK (cost_gbp >= 0),
  data_hash TEXT,
  error TEXT,
  synthetic INTEGER NOT NULL DEFAULT 0 CHECK (synthetic IN (0, 1)),
  started_at TEXT NOT NULL,
  finished_at TEXT,
  PRIMARY KEY (run_id, cell_id)
);
INSERT INTO market_cell_runs (run_id, cell_id, provider_job_id, effect_key, status, rows, with_email, max_cost_gbp, cost_gbp, data_hash, error, synthetic, started_at, finished_at) SELECT run_id, cell_id, provider_job_id, effect_key, status, rows, with_email, max_cost_gbp, cost_gbp, data_hash, error, synthetic, started_at, finished_at FROM market_cell_runs_copy;
DROP TABLE market_cell_runs_copy;
CREATE INDEX market_cell_runs_cell ON market_cell_runs (cell_id, started_at);
