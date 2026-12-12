-- Reverses 0007_outbound_facts (local and test use only).
ALTER TABLE sources DROP COLUMN retain_days;
ALTER TABLE contacts DROP COLUMN verify_result;
ALTER TABLE contacts DROP COLUMN verified_at;
ALTER TABLE contacts DROP COLUMN tool_id;
ALTER TABLE contacts DROP COLUMN provider;
DROP INDEX IF EXISTS business_origins_origin;
DROP TABLE IF EXISTS business_origins;
