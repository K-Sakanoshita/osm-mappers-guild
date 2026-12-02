PRAGMA foreign_keys=OFF;
BEGIN;
CREATE TABLE submissions_next (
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

INSERT INTO submissions_next (id, user_id, source_app, external_id, latitude, longitude, name, tags, source_info, status, request_id, osm_type, osm_id, changeset_id, review_comment, version, created_at, updated_at)
SELECT id, user_id, source_app, external_id, latitude, longitude, name, tags, source_info, status, request_id, osm_type, osm_id, changeset_id, review_comment, version, created_at, updated_at FROM submissions;
DROP TABLE submissions;
ALTER TABLE submissions_next RENAME TO submissions;
COMMIT;
PRAGMA foreign_keys=ON;
