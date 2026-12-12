-- Outbound overhaul Phase 1 (PLAN-outbound.md §4.4, §8): customers and cross-feeding.
-- cross_sell_log: at most one cross-sell touch per customer per 60 days (checked in code from here).
CREATE TABLE cross_sell_log (
  business_id TEXT NOT NULL,
  offer_id TEXT NOT NULL,
  touch_id TEXT,
  touched_at TEXT NOT NULL,
  synthetic INTEGER NOT NULL DEFAULT 0 CHECK (synthetic IN (0, 1)),
  PRIMARY KEY (business_id, touched_at)
);
-- A local business that matched no ICP but replied positively: input to the next icp_research run
-- (no model call at reply time).
CREATE TABLE candidate_icps (
  candidate_id TEXT PRIMARY KEY,
  business_id TEXT NOT NULL,
  reply_id TEXT,
  maps_category TEXT,
  sic_codes TEXT NOT NULL DEFAULT '[]',
  naics_codes TEXT NOT NULL DEFAULT '[]',
  market TEXT NOT NULL CHECK (market IN ('UK', 'US')),
  region TEXT,
  status TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'used', 'dismissed')),
  offer_research_id TEXT,
  synthetic INTEGER NOT NULL DEFAULT 0 CHECK (synthetic IN (0, 1)),
  created_at TEXT NOT NULL,
  UNIQUE (business_id, reply_id)
);
CREATE INDEX candidate_icps_status ON candidate_icps (status, created_at);
