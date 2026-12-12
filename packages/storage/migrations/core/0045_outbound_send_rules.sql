-- Outbound overhaul Phase 5 (PLAN-outbound.md §8): every paid per-business call says which business it
-- was for, so the cockpit can show spend on businesses never contacted (pull-based enrichment should keep
-- it near zero). Filled by the tool registry from the call's allocation; null for everything else.
ALTER TABLE cost_events ADD COLUMN business_id TEXT;
CREATE INDEX cost_events_business ON cost_events (business_id, at);
-- report@1's output: one row per business × campaign × offer, written only after the address was verified
-- valid and the comply pre-check passed. Findings come from data we hold and the business's own home page
-- (untrusted text, never sent to a model as instructions).
CREATE TABLE outbound_reports (
  report_id TEXT PRIMARY KEY,
  business_id TEXT NOT NULL,
  opportunity_id TEXT NOT NULL,
  offer_id TEXT NOT NULL,
  contact_id TEXT NOT NULL,
  findings TEXT NOT NULL DEFAULT '[]',
  uses_rank INTEGER NOT NULL DEFAULT 0 CHECK (uses_rank IN (0, 1)),
  cost_gbp REAL NOT NULL DEFAULT 0 CHECK (cost_gbp >= 0),
  run_id TEXT,
  synthetic INTEGER NOT NULL DEFAULT 0 CHECK (synthetic IN (0, 1)),
  created_at TEXT NOT NULL,
  UNIQUE (business_id, opportunity_id, offer_id)
);
CREATE INDEX outbound_reports_business ON outbound_reports (business_id, created_at);
