-- v4 Phase 5 (PLAN.md §5): margin tracking, the allocators and the autonomy ladder.

-- Per-opportunity P&L reads cost events by opportunity.
CREATE INDEX cost_events_opportunity ON cost_events (opportunity_id, at);

-- How each touch's price arm was chosen: 'hash' (before Phase 5, and while no arm has data),
-- 'bandit' (Thompson sampling with the 10% floor) or 'holdout' (the holdout keeps hash assignment).
ALTER TABLE touches ADD COLUMN arm_policy TEXT;

-- The weekly portfolio allocator's split. Advisory until real data (PLAN.md §5.2): the split arrives as
-- one budget decision; `mode` says whether it was only recommended or applied.
CREATE TABLE allocation_runs (
  run_id TEXT PRIMARY KEY,
  week TEXT NOT NULL,
  mode TEXT NOT NULL CHECK (mode IN ('advisory', 'applied')),
  total_gbp REAL NOT NULL CHECK (total_gbp >= 0),
  split TEXT NOT NULL,
  inputs_hash TEXT NOT NULL,
  seed TEXT NOT NULL,
  decision_id TEXT,
  synthetic INTEGER NOT NULL DEFAULT 0 CHECK (synthetic IN (0, 1)),
  created_at TEXT NOT NULL,
  UNIQUE (week, synthetic)
);

-- The autonomy ladder: one rung per node per opportunity (never per run), with its history.
CREATE TABLE node_autonomy (
  opportunity_id TEXT NOT NULL,
  version INTEGER NOT NULL,
  node_id TEXT NOT NULL,
  rung TEXT NOT NULL CHECK (rung IN ('R0', 'D1', 'S2', 'V3')),
  since TEXT NOT NULL,
  reason TEXT NOT NULL,
  synthetic INTEGER NOT NULL DEFAULT 0 CHECK (synthetic IN (0, 1)),
  PRIMARY KEY (opportunity_id, version, node_id)
);
CREATE TABLE node_autonomy_events (
  event_id TEXT PRIMARY KEY,
  opportunity_id TEXT NOT NULL,
  version INTEGER NOT NULL,
  node_id TEXT NOT NULL,
  from_rung TEXT NOT NULL,
  to_rung TEXT NOT NULL,
  direction TEXT NOT NULL CHECK (direction IN ('promote', 'demote')),
  reason TEXT NOT NULL,
  evidence TEXT NOT NULL DEFAULT '{}',
  approval_id TEXT,
  synthetic INTEGER NOT NULL DEFAULT 0 CHECK (synthetic IN (0, 1)),
  at TEXT NOT NULL
);
CREATE INDEX node_autonomy_events_node ON node_autonomy_events (opportunity_id, version, node_id, at);
