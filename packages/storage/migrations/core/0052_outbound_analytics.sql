-- Core build Phase 4 (brain/build-reports/core-build-plan.md §4.4): outbound wiring and analytics.

-- Revenue Archie types in by hand (an invoice paid by bank transfer, cash). Kept OUT of revenue_events on
-- purpose: revenue_events is the ledger the learning code reads (rule 12), and a hand-typed number must
-- never train anything. Shown in the analytics P&L, always labelled "manual". Never edited: a mistake is
-- corrected by a reversing entry (a negative amount that names the entry it reverses).
CREATE TABLE manual_revenue (
  entry_id TEXT PRIMARY KEY,
  received_on TEXT NOT NULL,          -- YYYY-MM-DD, the day the money arrived
  amount_gbp REAL NOT NULL CHECK (amount_gbp <> 0 AND amount_gbp BETWEEN -100000 AND 100000),
  market TEXT NOT NULL CHECK (market IN ('UK', 'US')),
  opportunity_id TEXT,
  ticket_id TEXT,
  business_id TEXT,
  note TEXT NOT NULL CHECK (length(note) BETWEEN 3 AND 500),
  reverses TEXT REFERENCES manual_revenue (entry_id),
  entered_by TEXT NOT NULL,
  entered_at TEXT NOT NULL
);
CREATE INDEX manual_revenue_on ON manual_revenue (received_on);

-- A readable view of what happened to each email (the plan's "email_events"): one row per send, bounce
-- and reply, from the tables that hold them. Opens are not tracked (Archie's decision I3), so there are
-- none. Read-only: nothing writes through it.
CREATE VIEW email_events AS
  SELECT t.touch_id AS touch_id, t.opportunity_id AS opportunity_id, t.business_id AS business_id,
         t.origin AS origin, t.market AS market, 'sent' AS kind, t.sent_at AS at,
         t.dry_run AS dry_run, t.synthetic AS synthetic, t.holdout AS holdout
    FROM touches t WHERE t.sent_at IS NOT NULL
  UNION ALL
  SELECT t.touch_id, t.opportunity_id, t.business_id, t.origin, t.market,
         CASE r.class WHEN 'bounce' THEN 'bounced' WHEN 'opt_out' THEN 'opted_out'
                      WHEN 'complaint' THEN 'complained' WHEN 'auto_reply' THEN 'auto_reply'
                      ELSE 'replied' END,
         r.received_at, t.dry_run, r.synthetic, t.holdout
    FROM replies r JOIN touches t ON t.touch_id = r.touch_id;
