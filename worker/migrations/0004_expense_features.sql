ALTER TABLE expenses ADD COLUMN recurrence_day INTEGER CHECK (recurrence_day BETWEEN 1 AND 31);
ALTER TABLE reminders ADD COLUMN last_attempt_at TEXT;
ALTER TABLE reminders ADD COLUMN failed_at TEXT;

CREATE INDEX expenses_recurring_due_idx ON expenses (due_date) WHERE recurrence_day IS NOT NULL;
