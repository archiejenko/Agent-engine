-- Archie's decision 2 (2026-12-13): Smartlead campaigns are created PAUSED and only Archie's dashboard
-- launch approval may start one. This table is the ENGINE's view of each provider campaign; the provider
-- sweep compares it with what Smartlead reports every 5 minutes, and any difference is corrected towards
-- "not sending" and raised as an incident.
--
-- engine_status:
--   awaiting_launch  created and paused; a launch card is open (or will open at the next send)
--   launch_approved  Archie approved the launch on the dashboard; the sweep re-checks, then starts it
--   active           started after the checks passed; sends may use it
--   paused           paused by the engine (a check failed, a mismatch, a safety pause); needs a new launch card
CREATE TABLE provider_campaigns (
  campaign_id TEXT PRIMARY KEY,
  provider TEXT NOT NULL,
  inbox_id TEXT NOT NULL,
  engine_status TEXT NOT NULL CHECK (engine_status IN ('awaiting_launch', 'launch_approved', 'active', 'paused')),
  -- The launch decision and Archie's owner approval for it (both set together, only by a dashboard approval).
  launch_decision_id TEXT,
  approval_id TEXT,
  -- The last launch-check snapshot shown on the card (sequence copy, inbox, tracking, daily limit): json.
  checks TEXT,
  -- What Smartlead last reported (e.g. DRAFTED, PAUSED, ACTIVE) and when.
  observed_status TEXT,
  observed_at TEXT,
  reason TEXT,
  synthetic INTEGER NOT NULL DEFAULT 0 CHECK (synthetic IN (0, 1)),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX provider_campaigns_status ON provider_campaigns (engine_status);

-- Every engine status change and every mismatch, append-only (the watcher reads mismatches).
CREATE TABLE provider_campaign_events (
  seq INTEGER PRIMARY KEY,
  campaign_id TEXT NOT NULL REFERENCES provider_campaigns (campaign_id),
  at TEXT NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('status', 'observed', 'mismatch', 'start', 'pause', 'check_failed')),
  from_status TEXT,
  to_status TEXT,
  observed_status TEXT,
  actor TEXT NOT NULL,
  detail TEXT NOT NULL DEFAULT '{}'
);
CREATE INDEX provider_campaign_events_kind ON provider_campaign_events (kind, at);
