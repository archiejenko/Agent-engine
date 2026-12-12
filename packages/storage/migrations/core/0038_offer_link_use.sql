-- v4 Phase 4c conditions (Archie, 2026-12-04): a checkout link is single-use, and a business has at most
-- one live link. used_at is set once, atomically, when the buyer starts checkout; revoked_at when a newer
-- link for the same business replaces it.
ALTER TABLE offer_links ADD COLUMN used_at TEXT;
ALTER TABLE offer_links ADD COLUMN revoked_at TEXT;
CREATE INDEX offer_links_business ON offer_links (business_id);
