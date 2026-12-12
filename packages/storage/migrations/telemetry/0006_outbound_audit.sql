-- Outbound overhaul Phase 1 (PLAN-outbound.md §6): every named-person send's audit row carries its
-- legitimate-interests assessment reference; origin and cell say where the lead came from.
ALTER TABLE audit_log ADD COLUMN lia_ref TEXT;
ALTER TABLE audit_log ADD COLUMN origin TEXT;
ALTER TABLE audit_log ADD COLUMN cell_id TEXT;
