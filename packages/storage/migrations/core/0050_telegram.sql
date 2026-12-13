-- Core build Phase 3 (brain/build-reports/core-phase3-telegram-plan.md): Telegram approvals.
-- Four small tables in the core database (they join decisions and tickets). Nothing here holds the bot
-- token or webhook secret: those are Workers secrets, read only through packages/infra/src/keys.ts.

-- Every update Telegram delivered, recorded FIRST, so a retried or repeated update does nothing twice.
CREATE TABLE telegram_updates (
  update_id INTEGER PRIMARY KEY,
  received_at TEXT NOT NULL,
  kind TEXT NOT NULL,
  outcome TEXT NOT NULL DEFAULT 'received'
);

-- One single-use code per decision button. The button carries only the code (callback_data is at most
-- 64 bytes); the decision and option are looked up here. A code is spent once, then never again.
CREATE TABLE telegram_codes (
  code TEXT PRIMARY KEY,
  decision_id TEXT NOT NULL,
  option TEXT NOT NULL,
  chat_message_id INTEGER,
  created_at TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  used_at TEXT
);
CREATE INDEX telegram_codes_decision ON telegram_codes (decision_id);

-- Every message we sent (or decided not to send), once per (kind, ref): a decision card, an alert, the
-- digest for a London date. Stops duplicate sends and lets us edit a card's buttons later.
CREATE TABLE telegram_messages (
  kind TEXT NOT NULL,
  ref TEXT NOT NULL,
  chat_message_id INTEGER,
  sent_at TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('sent', 'failed', 'closed')),
  error TEXT,
  PRIMARY KEY (kind, ref)
);

-- Ask: the force-reply prompt we sent, the question that came back and the answer.
CREATE TABLE telegram_asks (
  prompt_message_id INTEGER PRIMARY KEY,
  decision_id TEXT,
  ticket_id TEXT,
  asked_at TEXT NOT NULL,
  question TEXT,
  questioned_at TEXT,
  status TEXT NOT NULL DEFAULT 'prompted' CHECK (status IN ('prompted', 'asked', 'answered', 'refused', 'failed')),
  answer TEXT,
  answered_at TEXT
);
CREATE INDEX telegram_asks_status ON telegram_asks (status);
