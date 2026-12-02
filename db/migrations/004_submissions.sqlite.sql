-- External facility submissions (issue #9).
CREATE TABLE IF NOT EXISTS submissions (
  id INTEGER PRIMARY KEY,
  user_id INTEGER NOT NULL REFERENCES users(id),
  source_app VARCHAR(64) NOT NULL,
  external_id VARCHAR(128) NOT NULL,
  latitude DOUBLE NOT NULL,
  longitude DOUBLE NOT NULL,
  name VARCHAR(120) NOT NULL,
  tags TEXT NOT NULL,
  source_info TEXT NOT NULL,
  status VARCHAR(24) NOT NULL,
  request_id INTEGER UNIQUE REFERENCES requests(id),
  osm_type VARCHAR(8),
  osm_id BIGINT,
  changeset_id BIGINT,
  review_comment TEXT,
  version INTEGER NOT NULL DEFAULT 1,
  created_at DATETIME NOT NULL,
  updated_at DATETIME NOT NULL,
  UNIQUE (user_id, source_app, external_id)
);

CREATE TABLE IF NOT EXISTS submission_events (
  id INTEGER PRIMARY KEY,
  submission_id INTEGER NOT NULL REFERENCES submissions(id),
  actor_user_id INTEGER NOT NULL REFERENCES users(id),
  action VARCHAR(24) NOT NULL,
  comment TEXT,
  created_at DATETIME NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_submission_events_sender ON submission_events (actor_user_id, action, created_at);
