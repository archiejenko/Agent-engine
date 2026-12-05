-- Outbound overhaul Phase 1 (PLAN-outbound.md §4.1, §5, §6): every touch, opportunity and cost says
-- which origin it came from (icp | signal | local; never `lane`), which offer, and for a named-person
-- send, which contact and which legitimate-interests assessment (lia_ref). contact_kind is copied from
-- the contact (facts store) at send time, so the "named person needs a contact" rule is a CHECK here
-- and is enforced in code too.
ALTER TABLE touches ADD COLUMN origin TEXT CHECK (origin IS NULL OR origin IN ('icp', 'signal', 'local'));
ALTER TABLE touches ADD COLUMN contact_kind TEXT CHECK (contact_kind IS NULL OR (contact_kind IN ('role_address', 'named_person') AND (contact_kind <> 'named_person' OR contact_id IS NOT NULL)));
ALTER TABLE touches ADD COLUMN offer_id TEXT;
ALTER TABLE touches ADD COLUMN signal_ids TEXT NOT NULL DEFAULT '[]';
ALTER TABLE touches ADD COLUMN source_ids TEXT NOT NULL DEFAULT '[]';
ALTER TABLE touches ADD COLUMN lia_ref TEXT;
ALTER TABLE opportunities ADD COLUMN origin TEXT CHECK (origin IS NULL OR origin IN ('icp', 'signal', 'local'));
ALTER TABLE opportunities ADD COLUMN offer_id TEXT;
ALTER TABLE opportunities ADD COLUMN offer_research_id TEXT;
ALTER TABLE inboxes ADD COLUMN provider TEXT;
ALTER TABLE inboxes ADD COLUMN warmup_day INTEGER NOT NULL DEFAULT 0 CHECK (warmup_day >= 0);
ALTER TABLE inboxes ADD COLUMN health_reason TEXT;
-- cost_events already has node_id and opportunity_id (= the campaign).
ALTER TABLE cost_events ADD COLUMN origin TEXT;
ALTER TABLE cost_events ADD COLUMN cell_id TEXT;
CREATE INDEX touches_origin ON touches (origin, offer_id, sent_at);
CREATE INDEX cost_events_cell ON cost_events (cell_id, at);
