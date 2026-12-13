-- Core build Phase 3, follow-up 3 (Archie, 2026-12-13): a rolling 24-hour cap on the total value approved
-- from Telegram. One row per approval made from Telegram (saying no records nothing). A row is added
-- only if the last 24 hours' total plus this amount stays within the cap, in one statement, so two taps
-- at once can't both squeeze under it. The cap itself is config (packages/config/src/telegram.json).
CREATE TABLE telegram_approvals (
  decision_id TEXT PRIMARY KEY,
  option TEXT NOT NULL,
  class TEXT NOT NULL CHECK (class IN ('spend', 'send')),
  amount_gbp REAL NOT NULL CHECK (amount_gbp >= 0),
  approved_at TEXT NOT NULL
);
CREATE INDEX telegram_approvals_at ON telegram_approvals (approved_at);
