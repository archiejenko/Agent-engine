-- v4 Phase 3 (brain/build-reports/v4-phase3-plan.md §2.7).
-- model_jobs: batched model calls (Batch API). One row per node attempt (custom_id), so a result is never
-- paid for twice; a scheduled job submits pending rows as one batch and writes the results back.
CREATE TABLE model_jobs (
  custom_id TEXT PRIMARY KEY,
  run_id TEXT,
  node_ref TEXT NOT NULL,
  attempt INTEGER NOT NULL,
  request TEXT NOT NULL,
  request_hash TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('pending', 'submitted', 'done', 'failed')),
  batch_id TEXT,
  result TEXT,
  error TEXT,
  cost_gbp REAL NOT NULL DEFAULT 0,
  synthetic INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX model_jobs_status ON model_jobs (status, created_at);
CREATE INDEX model_jobs_batch ON model_jobs (batch_id);

-- provider_leads: every lead handed to the email provider (Smartlead), so a suppression that lands while
-- a lead is still queued there can pull it before it sends (Archie, 2026-12-01). Recipient is hashed.
CREATE TABLE provider_leads (
  provider TEXT NOT NULL,
  touch_id TEXT NOT NULL,
  campaign_id TEXT NOT NULL,
  lead_id TEXT,
  inbox_id TEXT,
  recipient TEXT NOT NULL,
  recipient_hash TEXT NOT NULL,
  recipient_domain TEXT NOT NULL,
  business_id TEXT,
  status TEXT NOT NULL CHECK (status IN ('queued', 'sent', 'withdrawn', 'unknown')),
  email_stats_id TEXT,
  synthetic INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (provider, touch_id)
);
CREATE INDEX provider_leads_recipient ON provider_leads (status, recipient_hash);
CREATE INDEX provider_leads_domain ON provider_leads (status, recipient_domain);
CREATE INDEX provider_leads_business ON provider_leads (status, business_id);
CREATE INDEX provider_leads_inbox_day ON provider_leads (inbox_id, created_at);

-- webhook_events: provider deliveries already handled (retries reuse the same id: ignored). The payload
-- is kept for reply events (the provider inbox reads them; inbound mail is untrusted data).
CREATE TABLE webhook_events (
  provider TEXT NOT NULL,
  event_id TEXT NOT NULL,
  kind TEXT NOT NULL,
  received_at TEXT NOT NULL,
  payload TEXT,
  PRIMARY KEY (provider, event_id)
);
CREATE INDEX webhook_events_kind ON webhook_events (provider, kind, received_at);

-- The provider's side of each inbox: its email account, its standing one-step campaign, its own daily
-- limit (the engine sends no more than the lower of this and its own warm-up limit).
ALTER TABLE inboxes ADD COLUMN provider_account_id TEXT;
ALTER TABLE inboxes ADD COLUMN provider_campaign_id TEXT;
ALTER TABLE inboxes ADD COLUMN provider_daily_limit INTEGER;
