-- v4 Phase 2 (decision 1, 2026-11-27): the third data lane, paid_own_use, on every table that holds a
-- lane. SQLite can't change a CHECK in place, so each table is rebuilt the way 0026_split rebuilt one:
-- copy the rows aside, drop, recreate with the wider CHECK, copy back, recreate indexes and triggers.
-- Every row is kept; foreign-key checks are deferred to the end of the migration (Cloudflare's D1
-- guidance). No table here is referenced with ON DELETE CASCADE. Rehearsed on a copy of production
-- before every deploy (pnpm rehearse:prod).
PRAGMA defer_foreign_keys = true;

-- lead_scores
CREATE TABLE _lead_scores_copy AS SELECT opportunity_id, module, module_version, note_hash, entity_id, as_of, score, expected_value_gbp, confidence, trace, lane, explore, status, rank, rationale, run_id, created_at, decided_at FROM lead_scores;
DROP TABLE lead_scores;
CREATE TABLE lead_scores (
  opportunity_id TEXT PRIMARY KEY,
  module TEXT NOT NULL,
  module_version INTEGER NOT NULL,
  note_hash TEXT NOT NULL,
  entity_id TEXT NOT NULL,
  as_of TEXT NOT NULL,
  score REAL NOT NULL,
  expected_value_gbp REAL NOT NULL,
  confidence REAL NOT NULL,
  trace TEXT NOT NULL,
  lane TEXT NOT NULL CHECK (lane IN ('open', 'paid_own_use', 'licensed')),
  explore INTEGER NOT NULL CHECK (explore IN (0, 1)),
  status TEXT NOT NULL CHECK (status IN ('proposed', 'approved', 'rejected', 'actioned')),
  rank INTEGER NOT NULL,
  rationale TEXT,
  run_id TEXT NOT NULL,
  created_at TEXT NOT NULL,
  decided_at TEXT
);
INSERT INTO lead_scores (opportunity_id, module, module_version, note_hash, entity_id, as_of, score, expected_value_gbp, confidence, trace, lane, explore, status, rank, rationale, run_id, created_at, decided_at) SELECT opportunity_id, module, module_version, note_hash, entity_id, as_of, score, expected_value_gbp, confidence, trace, lane, explore, status, rank, rationale, run_id, created_at, decided_at FROM _lead_scores_copy;
DROP TABLE _lead_scores_copy;
CREATE INDEX lead_scores_entity ON lead_scores (entity_id);
CREATE INDEX lead_scores_queue ON lead_scores (status, module, rank);

-- tasks
CREATE TABLE _tasks_copy AS SELECT task_id, idempotency_key, playbook, playbook_version, revenue_path, source_ref, lane, autonomy, status, budget_gbp, revenue_gbp, cost_gbp, priority, state, error, created_at, updated_at, synthetic FROM tasks;
DROP TABLE tasks;
CREATE TABLE tasks (
  task_id TEXT PRIMARY KEY,
  idempotency_key TEXT NOT NULL UNIQUE,
  playbook TEXT NOT NULL,
  playbook_version INTEGER NOT NULL,
  revenue_path TEXT NOT NULL,
  source_ref TEXT NOT NULL,
  lane TEXT NOT NULL CHECK (lane IN ('open', 'paid_own_use', 'licensed')),
  autonomy TEXT NOT NULL CHECK (autonomy IN ('L0', 'L1', 'L2', 'L3')),
  status TEXT NOT NULL CHECK (status IN ('queued', 'running', 'awaiting_approval', 'done', 'failed', 'cancelled')),
  budget_gbp REAL NOT NULL,
  revenue_gbp REAL NOT NULL DEFAULT 0,
  cost_gbp REAL NOT NULL DEFAULT 0,
  priority TEXT NOT NULL,
  state TEXT NOT NULL DEFAULT '{}',
  error TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
, synthetic INTEGER NOT NULL DEFAULT 0, entity_ref TEXT GENERATED ALWAYS AS (CASE WHEN instr(source_ref, ':entity:') > 0 THEN substr(source_ref, instr(source_ref, ':entity:') + 8) END) VIRTUAL);
INSERT INTO tasks (task_id, idempotency_key, playbook, playbook_version, revenue_path, source_ref, lane, autonomy, status, budget_gbp, revenue_gbp, cost_gbp, priority, state, error, created_at, updated_at, synthetic) SELECT task_id, idempotency_key, playbook, playbook_version, revenue_path, source_ref, lane, autonomy, status, budget_gbp, revenue_gbp, cost_gbp, priority, state, error, created_at, updated_at, synthetic FROM _tasks_copy;
DROP TABLE _tasks_copy;
CREATE INDEX tasks_created ON tasks (created_at);
CREATE INDEX tasks_entity ON tasks (entity_ref, created_at);
CREATE INDEX tasks_playbook ON tasks (playbook, created_at);
CREATE INDEX tasks_status ON tasks (status, priority, created_at);

-- graph_specs
CREATE TABLE _graph_specs_copy AS SELECT graph_id, version, parent_version, task_id, opportunity_id, hypothesis_id, spec, content_hash, registry_version, compiled, lane, worst_case_cost_gbp, autonomy, shape_fingerprint, status, attempt, synthetic, created_by, created_at FROM graph_specs;
DROP TABLE graph_specs;
CREATE TABLE graph_specs (
  graph_id TEXT NOT NULL,
  version INTEGER NOT NULL,
  parent_version INTEGER,
  task_id TEXT NOT NULL,
  opportunity_id TEXT,
  hypothesis_id TEXT,
  spec TEXT NOT NULL,
  content_hash TEXT,
  registry_version TEXT,
  compiled TEXT,
  lane TEXT CHECK (lane IS NULL OR lane IN ('open', 'paid_own_use', 'licensed')),
  worst_case_cost_gbp REAL,
  autonomy TEXT CHECK (autonomy IS NULL OR autonomy IN ('L0', 'L1', 'L2', 'L3')),
  shape_fingerprint TEXT,
  status TEXT NOT NULL CHECK (status IN ('drafting', 'probing', 'sandboxing', 'ready', 'approved', 'running', 'done', 'rejected', 'couldnt_plan', 'superseded')),
  attempt INTEGER NOT NULL DEFAULT 1,
  synthetic INTEGER NOT NULL DEFAULT 0,
  created_by TEXT NOT NULL,
  created_at TEXT NOT NULL,
  PRIMARY KEY (graph_id, version)
);
INSERT INTO graph_specs (graph_id, version, parent_version, task_id, opportunity_id, hypothesis_id, spec, content_hash, registry_version, compiled, lane, worst_case_cost_gbp, autonomy, shape_fingerprint, status, attempt, synthetic, created_by, created_at) SELECT graph_id, version, parent_version, task_id, opportunity_id, hypothesis_id, spec, content_hash, registry_version, compiled, lane, worst_case_cost_gbp, autonomy, shape_fingerprint, status, attempt, synthetic, created_by, created_at FROM _graph_specs_copy;
DROP TABLE _graph_specs_copy;
CREATE INDEX graph_specs_task ON graph_specs (task_id);

-- scout_signals
CREATE TABLE _scout_signals_copy AS SELECT signal_id, field, source_name, source_url, lane, entity_id, signal_type, value, taxonomy_node, market_key, market, observed_at, untrusted, synthetic, created_at FROM scout_signals;
DROP TABLE scout_signals;
CREATE TABLE scout_signals (
  signal_id TEXT PRIMARY KEY,
  field TEXT NOT NULL,
  source_name TEXT NOT NULL,
  source_url TEXT NOT NULL,
  lane TEXT NOT NULL CHECK (lane IN ('open', 'paid_own_use', 'licensed')),
  entity_id TEXT,
  signal_type TEXT NOT NULL,
  value TEXT NOT NULL,
  taxonomy_node TEXT NOT NULL,
  market_key TEXT NOT NULL,
  market TEXT NOT NULL,
  observed_at TEXT NOT NULL,
  untrusted INTEGER NOT NULL DEFAULT 1 CHECK (untrusted = 1),
  synthetic INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL
);
INSERT INTO scout_signals (signal_id, field, source_name, source_url, lane, entity_id, signal_type, value, taxonomy_node, market_key, market, observed_at, untrusted, synthetic, created_at) SELECT signal_id, field, source_name, source_url, lane, entity_id, signal_type, value, taxonomy_node, market_key, market, observed_at, untrusted, synthetic, created_at FROM _scout_signals_copy;
DROP TABLE _scout_signals_copy;
CREATE INDEX scout_signals_market ON scout_signals (market_key, observed_at);
CREATE INDEX scout_signals_observed ON scout_signals (observed_at);
