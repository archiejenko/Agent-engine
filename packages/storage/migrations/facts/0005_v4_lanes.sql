-- v4 Phase 2 (decision 1, 2026-11-27): the third data lane, paid_own_use, on every table that holds a
-- lane. SQLite can't change a CHECK in place, so each table is rebuilt the way 0026_split rebuilt one:
-- copy the rows aside, drop, recreate with the wider CHECK, copy back, recreate indexes and triggers.
-- Every row is kept; foreign-key checks are deferred to the end of the migration (Cloudflare's D1
-- guidance). No table here is referenced with ON DELETE CASCADE. Rehearsed on a copy of production
-- before every deploy (pnpm rehearse:prod).
PRAGMA defer_foreign_keys = true;

-- claims
CREATE TABLE _claims_copy AS SELECT claim_id, entity_id, raw_source_id, raw_name, field, value, source, source_tier, lane, method, evidence, observed_at, published_at, fetched_at, run_id, inserted_at FROM claims;
DROP TABLE claims;
CREATE TABLE claims (
  claim_id TEXT PRIMARY KEY,
  entity_id TEXT,
  raw_source_id TEXT NOT NULL,
  raw_name TEXT,
  field TEXT NOT NULL,
  value TEXT NOT NULL,
  source TEXT NOT NULL,
  source_tier INTEGER NOT NULL CHECK (source_tier BETWEEN 1 AND 5),
  lane TEXT NOT NULL CHECK (lane IN ('open', 'paid_own_use', 'licensed')),
  method TEXT NOT NULL CHECK (method IN ('api', 'bulk_file', 'scrape', 'llm_extract', 'human')),
  evidence TEXT,
  observed_at TEXT NOT NULL,
  published_at TEXT NOT NULL,
  fetched_at TEXT NOT NULL,
  run_id TEXT NOT NULL REFERENCES runs (run_id),
  inserted_at TEXT NOT NULL
);
INSERT INTO claims (claim_id, entity_id, raw_source_id, raw_name, field, value, source, source_tier, lane, method, evidence, observed_at, published_at, fetched_at, run_id, inserted_at) SELECT claim_id, entity_id, raw_source_id, raw_name, field, value, source, source_tier, lane, method, evidence, observed_at, published_at, fetched_at, run_id, inserted_at FROM _claims_copy;
DROP TABLE _claims_copy;
CREATE INDEX claims_entity_field ON claims (entity_id, field);
CREATE INDEX claims_run ON claims (run_id);
CREATE TRIGGER claims_no_delete BEFORE DELETE ON claims
BEGIN
  SELECT RAISE(ABORT, 'claims are append-only');
END;
CREATE TRIGGER claims_no_update BEFORE UPDATE ON claims
BEGIN
  SELECT RAISE(ABORT, 'claims are append-only');
END;

-- verified_facts
CREATE TABLE _verified_facts_copy AS SELECT entity_id, field, value, confidence, supporting_claims, conflicting_claims, lane, valid_from, first_observed_at, last_verified_at, expires_at, status, version FROM verified_facts;
DROP TABLE verified_facts;
CREATE TABLE verified_facts (
  entity_id TEXT NOT NULL,
  field TEXT NOT NULL,
  value TEXT NOT NULL,
  confidence REAL NOT NULL CHECK (confidence >= 0 AND confidence <= 1),
  supporting_claims TEXT NOT NULL,
  conflicting_claims TEXT NOT NULL,
  lane TEXT NOT NULL CHECK (lane IN ('open', 'paid_own_use', 'licensed')),
  valid_from TEXT NOT NULL,
  first_observed_at TEXT NOT NULL,
  last_verified_at TEXT NOT NULL,
  expires_at TEXT,
  status TEXT NOT NULL CHECK (status IN ('verified', 'conflict', 'stale', 'quarantined')),
  version INTEGER NOT NULL,
  PRIMARY KEY (entity_id, field)
);
INSERT INTO verified_facts (entity_id, field, value, confidence, supporting_claims, conflicting_claims, lane, valid_from, first_observed_at, last_verified_at, expires_at, status, version) SELECT entity_id, field, value, confidence, supporting_claims, conflicting_claims, lane, valid_from, first_observed_at, last_verified_at, expires_at, status, version FROM _verified_facts_copy;
DROP TABLE _verified_facts_copy;
CREATE INDEX verified_facts_field ON verified_facts (field, status);

-- verified_fact_versions
CREATE TABLE _verified_fact_versions_copy AS SELECT entity_id, field, version, value, confidence, supporting_claims, conflicting_claims, lane, valid_from, first_observed_at, last_verified_at, expires_at, status, recorded_at, run_id FROM verified_fact_versions;
DROP TABLE verified_fact_versions;
CREATE TABLE verified_fact_versions (
  entity_id TEXT NOT NULL,
  field TEXT NOT NULL,
  version INTEGER NOT NULL,
  value TEXT NOT NULL,
  confidence REAL NOT NULL CHECK (confidence >= 0 AND confidence <= 1),
  supporting_claims TEXT NOT NULL,
  conflicting_claims TEXT NOT NULL,
  lane TEXT NOT NULL CHECK (lane IN ('open', 'paid_own_use', 'licensed')),
  valid_from TEXT NOT NULL,
  first_observed_at TEXT NOT NULL,
  last_verified_at TEXT NOT NULL,
  expires_at TEXT,
  status TEXT NOT NULL CHECK (status IN ('verified', 'conflict', 'stale', 'quarantined')),
  recorded_at TEXT NOT NULL,
  run_id TEXT NOT NULL REFERENCES runs (run_id),
  PRIMARY KEY (entity_id, field, version)
);
INSERT INTO verified_fact_versions (entity_id, field, version, value, confidence, supporting_claims, conflicting_claims, lane, valid_from, first_observed_at, last_verified_at, expires_at, status, recorded_at, run_id) SELECT entity_id, field, version, value, confidence, supporting_claims, conflicting_claims, lane, valid_from, first_observed_at, last_verified_at, expires_at, status, recorded_at, run_id FROM _verified_fact_versions_copy;
DROP TABLE _verified_fact_versions_copy;
CREATE INDEX verified_fact_versions_pit ON verified_fact_versions (entity_id, field, valid_from);
CREATE INDEX verified_fact_versions_run ON verified_fact_versions (run_id);
