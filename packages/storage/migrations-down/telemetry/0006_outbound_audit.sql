-- Reverses 0006_outbound_audit (local and test use only).
ALTER TABLE audit_log DROP COLUMN cell_id;
ALTER TABLE audit_log DROP COLUMN origin;
ALTER TABLE audit_log DROP COLUMN lia_ref;
