-- Reverses 0036_v4_phase3 (local and test use only).
ALTER TABLE inboxes DROP COLUMN provider_daily_limit;
ALTER TABLE inboxes DROP COLUMN provider_campaign_id;
ALTER TABLE inboxes DROP COLUMN provider_account_id;
DROP INDEX webhook_events_kind;
DROP TABLE webhook_events;
DROP INDEX provider_leads_inbox_day;
DROP INDEX provider_leads_business;
DROP INDEX provider_leads_domain;
DROP INDEX provider_leads_recipient;
DROP TABLE provider_leads;
DROP INDEX model_jobs_batch;
DROP INDEX model_jobs_status;
DROP TABLE model_jobs;
