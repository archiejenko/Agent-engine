-- Outbound overhaul Phase 1 (PLAN-outbound.md §7): the lead-burn ledger and the hard gate's source of
-- truth. No business is enriched, reported, verified, written to or sent to unless it has a row here,
-- and a row exists only after Archie approved the campaign (approval_id -> owner_approvals). Only the
-- plan.decide path writes it; agents can't (rule 14, architecture test).
CREATE TABLE campaign_allocations (
  opportunity_id TEXT NOT NULL,
  version INTEGER NOT NULL CHECK (version >= 1),
  business_id TEXT NOT NULL,
  cell_id TEXT,
  origin TEXT NOT NULL CHECK (origin IN ('icp', 'signal', 'local')),
  state TEXT NOT NULL CHECK (state IN ('approved', 'queued', 'enriched', 'held', 'sent', 'cooling', 'released', 'exhausted')),
  approval_id TEXT NOT NULL CHECK (approval_id <> ''),
  plan_id TEXT,
  approved_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  synthetic INTEGER NOT NULL DEFAULT 0 CHECK (synthetic IN (0, 1)),
  PRIMARY KEY (opportunity_id, business_id),
  FOREIGN KEY (opportunity_id, version) REFERENCES opportunities (opportunity_id, version)
);
CREATE INDEX campaign_allocations_business ON campaign_allocations (business_id, state);
CREATE INDEX campaign_allocations_cell ON campaign_allocations (cell_id, state);

-- Every state change, append-only (triggers refuse UPDATE and DELETE).
CREATE TABLE allocation_events (
  event_id TEXT PRIMARY KEY,
  opportunity_id TEXT NOT NULL,
  business_id TEXT NOT NULL,
  from_state TEXT,
  to_state TEXT NOT NULL,
  reason TEXT NOT NULL,
  actor TEXT NOT NULL,
  approval_id TEXT,
  synthetic INTEGER NOT NULL DEFAULT 0 CHECK (synthetic IN (0, 1)),
  at TEXT NOT NULL
);
CREATE INDEX allocation_events_pair ON allocation_events (opportunity_id, business_id, at);
CREATE TRIGGER allocation_events_no_update BEFORE UPDATE ON allocation_events
BEGIN
  SELECT RAISE(ABORT, 'allocation_events is append-only');
END;
CREATE TRIGGER allocation_events_no_delete BEFORE DELETE ON allocation_events
BEGIN
  SELECT RAISE(ABORT, 'allocation_events is append-only');
END;
