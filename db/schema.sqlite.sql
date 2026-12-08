-- OSM Mappers Guild — SQLite schema (開発用。本番は schema.mysql.sql を使用)
-- APIのコードは MySQL / SQLite 両対応で、SQLは共通化してある。

CREATE TABLE IF NOT EXISTS users (
  id           INTEGER PRIMARY KEY AUTOINCREMENT,
  osm_user_id  INTEGER NOT NULL UNIQUE,
  display_name TEXT NOT NULL,
  guild_name   TEXT NULL,
  guild_name_updated_at TEXT NULL,
  guild_admin  INTEGER NULL,
  created_at   TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_users_guild_name ON users (guild_name);

CREATE TABLE IF NOT EXISTS requests (
  id           INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id      INTEGER NOT NULL REFERENCES users (id),
  title        TEXT NOT NULL,
  description  TEXT NOT NULL,
  category     TEXT NOT NULL,
  quest_kind   VARCHAR(16) NOT NULL DEFAULT 'single',
  difficulty   VARCHAR(16) NULL,
  difficulty_factors TEXT NULL,
  reward_text  TEXT,
  area_geojson TEXT NOT NULL,
  status       TEXT NOT NULL DEFAULT 'open',
  expires_at   TEXT NULL,
  verification_method TEXT NULL,
  registration_closed INTEGER NOT NULL DEFAULT 0,
  created_at   TEXT NOT NULL,
  updated_at   TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_requests_quest_kind ON requests (quest_kind, updated_at, id);
CREATE INDEX IF NOT EXISTS idx_requests_status ON requests (status);
CREATE INDEX IF NOT EXISTS idx_requests_user ON requests (user_id);

CREATE TABLE IF NOT EXISTS assignments (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  request_id INTEGER NOT NULL REFERENCES requests (id) ON DELETE CASCADE,
  user_id    INTEGER NOT NULL REFERENCES users (id),
  daily_topic_id TEXT NULL,
  status     TEXT NOT NULL DEFAULT 'joined',
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE (request_id, user_id)
);
CREATE INDEX IF NOT EXISTS idx_assignments_request ON assignments (request_id);

CREATE TABLE IF NOT EXISTS assignment_changesets (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  assignment_id INTEGER NOT NULL REFERENCES assignments (id) ON DELETE CASCADE,
  changeset_id  INTEGER NOT NULL,
  created_at    TEXT NOT NULL,
  UNIQUE (assignment_id, changeset_id)
);

CREATE TABLE IF NOT EXISTS review_events (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  request_id    INTEGER NOT NULL REFERENCES requests (id) ON DELETE CASCADE,
  assignment_id INTEGER,
  actor_user_id INTEGER NOT NULL REFERENCES users (id),
  event_type    TEXT NOT NULL,
  comment       TEXT,
  created_at    TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_events_request ON review_events (request_id, created_at);

-- 依頼または成果へのいいね（いずれか一方のみ指定）
CREATE TABLE IF NOT EXISTS likes (
  request_id INTEGER REFERENCES requests (id) ON DELETE CASCADE,
  assignment_id INTEGER REFERENCES assignments (id) ON DELETE CASCADE,
  user_id INTEGER NOT NULL REFERENCES users (id),
  created_at TEXT NOT NULL,
  CHECK ((request_id IS NOT NULL) <> (assignment_id IS NOT NULL)),
  UNIQUE (request_id, user_id),
  UNIQUE (assignment_id, user_id)
);
CREATE INDEX IF NOT EXISTS idx_likes_user ON likes (user_id);

-- External facility submissions (issue #9).
CREATE TABLE IF NOT EXISTS submissions (
  id INTEGER PRIMARY KEY,
  user_id INTEGER REFERENCES users(id),
  source_app VARCHAR(64) NOT NULL,
  external_id VARCHAR(128) NOT NULL,
  anonymous_external_id VARCHAR(128),
  latitude DOUBLE NOT NULL,
  longitude DOUBLE NOT NULL,
  name VARCHAR(120) NOT NULL,
  tags TEXT NOT NULL,
  source_info TEXT NOT NULL,
  status VARCHAR(24) NOT NULL,
  request_id INTEGER UNIQUE REFERENCES requests(id),
  quest_request_id INTEGER REFERENCES requests(id),
  osm_type VARCHAR(8),
  osm_id BIGINT,
  changeset_id BIGINT,
  review_comment TEXT,
  version INTEGER NOT NULL DEFAULT 1,
  created_at DATETIME NOT NULL,
  updated_at DATETIME NOT NULL,
  UNIQUE (user_id, source_app, external_id),
  UNIQUE (source_app, anonymous_external_id)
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

CREATE TABLE IF NOT EXISTS submission_mappings (
  source_app VARCHAR(64) COLLATE BINARY NOT NULL,
  external_id VARCHAR(128) COLLATE BINARY NOT NULL,
  receipt_id BIGINT NOT NULL,
  osm_type VARCHAR(8),
  osm_id BIGINT,
  version BIGINT NOT NULL,
  PRIMARY KEY (source_app, external_id)
);

CREATE TABLE IF NOT EXISTS submission_mapping_history (
  source_app VARCHAR(64) COLLATE BINARY NOT NULL,
  external_id VARCHAR(128) COLLATE BINARY NOT NULL,
  version BIGINT NOT NULL,
  osm_type VARCHAR(8),
  osm_id BIGINT,
  actor_user_id BIGINT,
  reason TEXT,
  created_at DATETIME NOT NULL,
  PRIMARY KEY (source_app, external_id, version)
);
CREATE TABLE IF NOT EXISTS request_regions (
  request_id INTEGER NOT NULL REFERENCES requests (id) ON DELETE CASCADE,
  region_code TEXT NOT NULL,
  PRIMARY KEY (request_id, region_code)
);
CREATE INDEX IF NOT EXISTS idx_request_regions_code ON request_regions (region_code, request_id);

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

CREATE TABLE IF NOT EXISTS daily_quest_days (
  period_key TEXT NOT NULL PRIMARY KEY,
  request_id INTEGER UNIQUE,
  topics TEXT NOT NULL,
  finalized_at TEXT NULL,
  FOREIGN KEY (request_id) REFERENCES requests (id) ON DELETE SET NULL
);
