-- Departments plan PR 3: agent timers. Follow-ups (one-off deadlines an agent sets with set_followup) and
-- schedules (recurring, from a department's spec), each tagged with its department. The cron (every 5
-- minutes, decision H) writes an event to the department's inbox for each due timer. Timers never start
-- runs themselves. The older `followups` table (email-sequence follow-ups for the legacy sme_outreach
-- path) is separate and unchanged.
CREATE TABLE timers (
  timer_id TEXT PRIMARY KEY,
  department TEXT NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('followup', 'schedule')),
  ticket_id TEXT,
  task_id TEXT,
  reason TEXT NOT NULL CHECK (length(reason) BETWEEN 1 AND 300),
  due_at TEXT NOT NULL,
  -- Schedules only: {"every":"day","at":"08:00","tz":"Europe/London"} or {"every_minutes":N}.
  recurrence TEXT,
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'done', 'cancelled')),
  created_by TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  synthetic INTEGER NOT NULL DEFAULT 0 CHECK (synthetic IN (0, 1)),
  CHECK ((kind = 'schedule') = (recurrence IS NOT NULL))
);
CREATE INDEX timers_due ON timers (status, due_at);
CREATE INDEX timers_task ON timers (task_id, status);
