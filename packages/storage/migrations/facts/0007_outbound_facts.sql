-- Outbound overhaul Phase 1 (PLAN-outbound.md §4.1, §3.4, §4): one business record however many
-- origins find it; business_origins says which origins found it, from which source, first when.
CREATE TABLE business_origins (
  business_id TEXT NOT NULL REFERENCES businesses (business_id),
  origin TEXT NOT NULL CHECK (origin IN ('icp', 'signal', 'local')),
  source_id TEXT NOT NULL,
  first_seen_at TEXT NOT NULL,
  run_id TEXT,
  synthetic INTEGER NOT NULL DEFAULT 0 CHECK (synthetic IN (0, 1)),
  PRIMARY KEY (business_id, origin)
);
CREATE INDEX business_origins_origin ON business_origins (origin, first_seen_at);

-- Contact provenance for named-person sends: which provider and registry tool found it, and the raw
-- verifier result (NeverBounce: valid | invalid | disposable | catchall | unknown).
ALTER TABLE contacts ADD COLUMN provider TEXT;
ALTER TABLE contacts ADD COLUMN tool_id TEXT;
ALTER TABLE contacts ADD COLUMN verified_at TEXT;
ALTER TABLE contacts ADD COLUMN verify_result TEXT CHECK (verify_result IS NULL OR verify_result IN ('valid', 'invalid', 'disposable', 'catchall', 'unknown'));
-- Retention for vendor data (decision D2: 365 days for businesses never approved into a campaign).
ALTER TABLE sources ADD COLUMN retain_days INTEGER CHECK (retain_days IS NULL OR retain_days > 0);
