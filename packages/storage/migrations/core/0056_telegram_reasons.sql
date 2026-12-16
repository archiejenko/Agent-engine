-- Departments step 3: Telegram reject-with-reason (Archie, 2026-12-16). A card's "No, here's why" button
-- sends a force-reply prompt; Archie's reply rejects the decision with his words as the comment, and
-- those words become a lesson for the department. One row per prompt; the reply is used once.
CREATE TABLE telegram_reasons (
  prompt_message_id INTEGER PRIMARY KEY,
  decision_id TEXT NOT NULL,
  -- The button's single-use code: spent when the reply decides, so a double reply can't decide twice.
  code TEXT NOT NULL,
  prompted_at TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'prompted' CHECK (status IN ('prompted', 'used')),
  reason TEXT CHECK (reason IS NULL OR length(reason) BETWEEN 1 AND 2000),
  used_at TEXT,
  lesson_path TEXT
);
CREATE INDEX telegram_reasons_decision ON telegram_reasons (decision_id);
