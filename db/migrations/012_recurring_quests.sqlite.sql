ALTER TABLE requests ADD COLUMN expires_at TEXT NULL;
ALTER TABLE requests ADD COLUMN verification_method TEXT NULL;

CREATE TABLE IF NOT EXISTS quest_templates (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  quest_kind TEXT NOT NULL,
  title TEXT NOT NULL,
  description TEXT NOT NULL,
  category TEXT NOT NULL,
  difficulty TEXT NULL,
  verification_method TEXT NOT NULL,
  enabled INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE IF NOT EXISTS quest_occurrences (
  template_id INTEGER NOT NULL REFERENCES quest_templates (id),
  period_key TEXT NOT NULL,
  request_id INTEGER UNIQUE REFERENCES requests (id) ON DELETE SET NULL,
  PRIMARY KEY (template_id, period_key)
);
