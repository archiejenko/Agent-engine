-- Outbound overhaul Phase 2 (PLAN-outbound.md §3.3, §3.4): which businesses a Market Map cell holds,
-- with the Maps listing's latest attributes (lane paid_own_use, source treg_local_business). Claims are
-- keyed by Companies House numbers, so a listing's attributes live here (not as claims) for every
-- business, matched or not. Densities and re-map deltas read this table, never raw CSV rows.
-- Never stored: review text, reviewer or owner names, free-mail or (UK) unmatched email addresses.
CREATE TABLE cell_members (
  cell_id TEXT NOT NULL,
  business_id TEXT NOT NULL REFERENCES businesses (business_id),
  market TEXT NOT NULL CHECK (market IN ('UK', 'US')),
  -- how the row was placed in its region: lad:<code>, zcta:<zip>, entity (the matched company's
  -- registered office), queried (no postcode/ZIP match: kept in the queried cell, flagged)
  placed_by TEXT NOT NULL,
  -- matched to a registry company (UK: Companies House) or not (a bz: business)
  registry_match INTEGER NOT NULL DEFAULT 0 CHECK (registry_match IN (0, 1)),
  recipient_type TEXT NOT NULL CHECK (recipient_type IN ('corporate', 'sole_trader', 'partnership', 'unknown')),
  rating REAL CHECK (rating IS NULL OR (rating >= 0 AND rating <= 5)),
  review_count INTEGER CHECK (review_count IS NULL OR review_count >= 0),
  has_website INTEGER NOT NULL CHECK (has_website IN (0, 1)),
  domain TEXT,
  has_email INTEGER NOT NULL DEFAULT 0 CHECK (has_email IN (0, 1)),
  free_mail INTEGER NOT NULL DEFAULT 0 CHECK (free_mail IN (0, 1)),
  claimed INTEGER CHECK (claimed IS NULL OR claimed IN (0, 1)),
  business_status TEXT,
  first_run_id TEXT NOT NULL,
  last_run_id TEXT NOT NULL,
  first_seen_at TEXT NOT NULL,
  last_seen_at TEXT NOT NULL,
  synthetic INTEGER NOT NULL DEFAULT 0 CHECK (synthetic IN (0, 1)),
  PRIMARY KEY (cell_id, business_id)
);
CREATE INDEX cell_members_business ON cell_members (business_id);
CREATE INDEX cell_members_run ON cell_members (cell_id, last_run_id);
