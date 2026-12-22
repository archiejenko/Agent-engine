-- Erasure (Archie, 2026-12-22): the ONLY edit ever made to a claim. A non-Companies House claim that names an
-- erased person keeps its row; its value becomes "[redacted]" and these record why and when. Redacted claims
-- no longer count towards any fact. Companies House claims are never redacted (enforced in code and tested).
ALTER TABLE claims ADD COLUMN redacted_reason TEXT CHECK (redacted_reason IS NULL OR redacted_reason = 'erasure');
ALTER TABLE claims ADD COLUMN redacted_at TEXT;

-- The append-only trigger now lets exactly one update through: erasure's redaction of a claim that isn't from
-- Companies House, setting the marker value and evidence and nothing else. Every other update still aborts.
DROP TRIGGER claims_no_update;
CREATE TRIGGER claims_no_update BEFORE UPDATE ON claims
WHEN NOT (
  OLD.redacted_reason IS NULL
  AND NEW.redacted_reason = 'erasure'
  AND NEW.redacted_at IS NOT NULL
  AND OLD.source NOT LIKE 'companies_house%'
  AND NEW.value = '"[redacted]"'
  AND (NEW.evidence IS NULL AND OLD.evidence IS NULL
    OR NEW.evidence IN ('{"kind":"span","ref":"redacted:erasure","text":"[redacted]"}', '{"kind":"record","ref":"redacted:erasure"}'))
  AND NEW.claim_id = OLD.claim_id AND NEW.entity_id IS OLD.entity_id AND NEW.raw_source_id = OLD.raw_source_id
  AND NEW.raw_name IS OLD.raw_name AND NEW.field = OLD.field AND NEW.source = OLD.source
  AND NEW.source_tier = OLD.source_tier AND NEW.lane = OLD.lane AND NEW.method = OLD.method
  AND NEW.observed_at = OLD.observed_at AND NEW.published_at = OLD.published_at
  AND NEW.fetched_at = OLD.fetched_at AND NEW.run_id = OLD.run_id AND NEW.inserted_at = OLD.inserted_at
)
BEGIN
  SELECT RAISE(ABORT, 'claims are append-only');
END;
