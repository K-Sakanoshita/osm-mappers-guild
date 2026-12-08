ALTER TABLE assignments ADD COLUMN daily_topic_id TEXT NULL;

CREATE TABLE IF NOT EXISTS daily_quest_days (
  period_key TEXT NOT NULL PRIMARY KEY,
  request_id INTEGER UNIQUE,
  topics TEXT NOT NULL,
  finalized_at TEXT NULL,
  FOREIGN KEY (request_id) REFERENCES requests (id) ON DELETE SET NULL
);
