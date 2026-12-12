-- Outbound overhaul Phase 1 (PLAN-outbound.md §3.1, §9): the Market Map and the plan generator.
-- cell_id is deterministic: <market>:<region_code>:<maps_category_slug>. One row per cell holds the
-- latest mapping state; market_cell_runs keeps every run. Burn (mapped/approved/contacted/...) is NOT
-- stored: it is computed at read time from campaign_allocations, touches, suppressions and cooldown.
CREATE TABLE market_cells (
  cell_id TEXT PRIMARY KEY CHECK (cell_id GLOB 'UK:*:*' OR cell_id GLOB 'US:*:*'),
  market TEXT NOT NULL CHECK (market IN ('UK', 'US')),
  region_code TEXT NOT NULL,
  region_name TEXT NOT NULL,
  maps_category TEXT NOT NULL,
  sic_codes TEXT NOT NULL DEFAULT '[]',
  naics_codes TEXT NOT NULL DEFAULT '[]',
  -- counts
  registry_count INTEGER CHECK (registry_count IS NULL OR registry_count >= 0),
  registry_source TEXT,
  registry_as_of TEXT,
  treg_rows INTEGER NOT NULL DEFAULT 0 CHECK (treg_rows >= 0),
  treg_with_email INTEGER NOT NULL DEFAULT 0 CHECK (treg_with_email >= 0),
  coverage REAL,
  -- signal densities: shares of treg_rows (0..1); the lazily filled ones carry their sample size
  densities TEXT NOT NULL DEFAULT '{}',
  -- UK reachability shares (null for US cells)
  ch_match_rate REAL,
  corporate_share REAL,
  free_mail_share REAL,
  sole_trader_share REAL,
  -- offer_id -> count of businesses whose signals trigger it (all offers, decision D6)
  offer_fit TEXT NOT NULL DEFAULT '{}',
  priority INTEGER NOT NULL DEFAULT 0,
  mapped_at TEXT,
  cost_gbp REAL NOT NULL DEFAULT 0 CHECK (cost_gbp >= 0),
  source_ids TEXT NOT NULL DEFAULT '[]',
  run_id TEXT,
  synthetic INTEGER NOT NULL DEFAULT 0 CHECK (synthetic IN (0, 1)),
  updated_at TEXT NOT NULL
);
CREATE INDEX market_cells_market ON market_cells (market, region_code, maps_category);

CREATE TABLE market_cell_runs (
  run_id TEXT NOT NULL,
  cell_id TEXT NOT NULL REFERENCES market_cells (cell_id),
  provider_job_id TEXT,
  effect_key TEXT,
  status TEXT NOT NULL CHECK (status IN ('validated', 'started', 'polling', 'done', 'failed', 'over_budget')),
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
CREATE INDEX market_cell_runs_cell ON market_cell_runs (cell_id, started_at);

-- One outbound plan = one Needs-you decision with campaign sub-cards (§9). Deterministic: the same
-- inputs_hash gives the same campaigns.
CREATE TABLE plan_proposals (
  plan_id TEXT PRIMARY KEY,
  inputs_hash TEXT NOT NULL,
  campaigns TEXT NOT NULL,
  decision_id TEXT,
  status TEXT NOT NULL DEFAULT 'proposed' CHECK (status IN ('proposed', 'decided', 'defaulted', 'superseded')),
  synthetic INTEGER NOT NULL DEFAULT 0 CHECK (synthetic IN (0, 1)),
  created_at TEXT NOT NULL,
  decided_at TEXT
);
CREATE INDEX plan_proposals_status ON plan_proposals (status, created_at);

-- A rejected cell x offer isn't proposed again for 30 days unless its data hash changes.
CREATE TABLE cell_rejections (
  cell_id TEXT NOT NULL,
  offer_id TEXT NOT NULL,
  rejected_at TEXT NOT NULL,
  data_hash TEXT NOT NULL,
  plan_id TEXT,
  synthetic INTEGER NOT NULL DEFAULT 0 CHECK (synthetic IN (0, 1)),
  PRIMARY KEY (cell_id, offer_id, rejected_at)
);
