-- Outbound overhaul Phase 1 (PLAN-outbound.md §5, §8): the offers we sell and the research behind an
-- ICP. Offers are loaded from packages/config/src/offers.json (Zod-checked); a config change is a new
-- version row, never an edit in place. Only web_build is fulfilment_ready at start (decision D6).
CREATE TABLE offers (
  offer_id TEXT NOT NULL CHECK (offer_id IN ('web_build', 'marketing', 'video', 'reputation', 'sales_systems')),
  version INTEGER NOT NULL CHECK (version >= 1),
  name TEXT NOT NULL,
  trigger_signals TEXT NOT NULL DEFAULT '[]',
  price_gbp REAL CHECK (price_gbp IS NULL OR price_gbp >= 0),
  price_usd REAL CHECK (price_usd IS NULL OR price_usd >= 0),
  cost_to_serve_gbp REAL NOT NULL CHECK (cost_to_serve_gbp >= 0),
  fulfilment_ready INTEGER NOT NULL DEFAULT 0 CHECK (fulfilment_ready IN (0, 1)),
  daily_fulfilment_cap INTEGER NOT NULL DEFAULT 0 CHECK (daily_fulfilment_cap >= 0),
  uses_rank INTEGER NOT NULL DEFAULT 0 CHECK (uses_rank IN (0, 1)),
  config_hash TEXT NOT NULL,
  created_at TEXT NOT NULL,
  PRIMARY KEY (offer_id, version)
);

-- One row per URL researched by icp_research@1 (Gemini, decision D3). summary/proof/pricing are kept
-- only with evidence quotes found in the fetched page (the evidence-span rule).
CREATE TABLE offer_research (
  offer_research_id TEXT PRIMARY KEY,
  url TEXT NOT NULL,
  fetched_at TEXT,
  summary TEXT,
  proof TEXT NOT NULL DEFAULT '[]',
  pricing TEXT NOT NULL DEFAULT '[]',
  model TEXT,
  calls INTEGER NOT NULL DEFAULT 0 CHECK (calls >= 0),
  cost_gbp REAL NOT NULL DEFAULT 0 CHECK (cost_gbp >= 0),
  status TEXT NOT NULL DEFAULT 'queued' CHECK (status IN ('queued', 'running', 'done', 'failed')),
  run_id TEXT,
  synthetic INTEGER NOT NULL DEFAULT 0 CHECK (synthetic IN (0, 1)),
  created_at TEXT NOT NULL
);
CREATE INDEX offer_research_url ON offer_research (url, created_at);

-- ICPs are segments with a link to their research, labelled 'hypothesis' until outcomes exist.
ALTER TABLE segments ADD COLUMN offer_research_id TEXT;
ALTER TABLE segments ADD COLUMN label TEXT CHECK (label IS NULL OR label IN ('hypothesis', 'tested'));
