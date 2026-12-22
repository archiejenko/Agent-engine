-- Erasure requests (Archie, 2026-12-22; docs/plans/erasure.md). One row per request to erase a person.
-- Holds hashes only (keyed with ERASURE_HASH_KEY): never the email, the name or the company.
CREATE TABLE erasure_requests (
  request_id TEXT PRIMARY KEY,
  received_at TEXT NOT NULL,
  -- One month after receipt (UK GDPR); shown on the Hub's go-live list while the request is open.
  due_at TEXT NOT NULL,
  channel TEXT NOT NULL CHECK (channel IN ('reply', 'email', 'other')),
  email_hmac TEXT,
  person_hmac TEXT,
  identity_check TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'approved', 'done', 'cancelled')),
  decision_id TEXT,
  approval_id TEXT,
  -- What the search found (place, action, count, reason): counts only, no content.
  found TEXT NOT NULL DEFAULT '[]',
  -- Rows wiped per place, and what was kept and why, after the run.
  counts TEXT NOT NULL DEFAULT '{}',
  kept TEXT NOT NULL DEFAULT '[]',
  -- Steps outside the engine, ticked by Archie: [{ key, label, done_at }].
  manual TEXT NOT NULL DEFAULT '[]',
  note TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  completed_at TEXT,
  CHECK (email_hmac IS NOT NULL OR person_hmac IS NOT NULL)
);
CREATE INDEX erasure_requests_status ON erasure_requests (status, due_at);
