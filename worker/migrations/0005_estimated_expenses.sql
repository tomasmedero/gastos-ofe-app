CREATE TABLE expenses_next (
  id TEXT PRIMARY KEY,
  person TEXT NOT NULL CHECK (person IN ('Ofelia', 'Andrea')),
  description TEXT NOT NULL,
  cents INTEGER CHECK (cents > 0),
  due_date TEXT,
  email TEXT,
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'paid')),
  created_at TEXT NOT NULL,
  paid_at TEXT,
  recurrence_day INTEGER CHECK (recurrence_day BETWEEN 1 AND 31),
  estimated_date TEXT,
  generated_from TEXT UNIQUE,
  CHECK (cents IS NOT NULL OR (estimated_date IS NOT NULL AND status = 'pending'))
);

INSERT INTO expenses_next (id, person, description, cents, due_date, email, status, created_at, paid_at, recurrence_day)
SELECT id, person, description, cents, due_date, email, status, created_at, paid_at, recurrence_day FROM expenses;

CREATE TABLE reminders_next (
  expense_id TEXT NOT NULL REFERENCES expenses_next(id) ON DELETE CASCADE,
  due_date TEXT NOT NULL,
  days_before INTEGER NOT NULL CHECK (days_before IN (0, 1, 2)),
  status TEXT NOT NULL CHECK (status IN ('sending', 'sent')),
  lease_until INTEGER,
  sent_at TEXT,
  last_attempt_at TEXT,
  failed_at TEXT,
  PRIMARY KEY (expense_id, due_date, days_before)
);

INSERT INTO reminders_next SELECT expense_id, due_date, days_before, status, lease_until, sent_at, last_attempt_at, failed_at FROM reminders;

DROP TABLE reminders;
DROP TABLE expenses;
ALTER TABLE expenses_next RENAME TO expenses;
ALTER TABLE reminders_next RENAME TO reminders;

CREATE INDEX expenses_reminders_idx ON expenses (status, COALESCE(due_date, estimated_date)) WHERE email IS NOT NULL;
CREATE INDEX expenses_recurring_due_idx ON expenses (due_date) WHERE recurrence_day IS NOT NULL AND estimated_date IS NULL;
