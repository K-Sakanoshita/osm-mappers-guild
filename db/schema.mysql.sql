-- OSM Mappers Guild — MySQL schema (Phase 1 MVP)
-- 文字コードは utf8mb4 を想定。作成したDBに対してこのSQLを実行してください。

CREATE TABLE IF NOT EXISTS users (
  id           BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
  osm_user_id  BIGINT NOT NULL,
  display_name VARCHAR(191) NOT NULL,
  guild_name   VARCHAR(40) CHARACTER SET utf8mb4 COLLATE utf8mb4_bin NULL,
  guild_name_updated_at DATETIME NULL,
  guild_admin  TINYINT NULL,
  created_at   DATETIME NOT NULL,
  PRIMARY KEY (id),
  UNIQUE KEY uq_users_osm_user_id (osm_user_id),
  KEY idx_users_guild_name (guild_name)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

CREATE TABLE IF NOT EXISTS requests (
  id           BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
  user_id      BIGINT UNSIGNED NOT NULL,
  title        VARCHAR(120) NOT NULL,
  description  TEXT NOT NULL,
  category     VARCHAR(40) NOT NULL,
  quest_kind   VARCHAR(16) NOT NULL DEFAULT 'single',
  difficulty   VARCHAR(16) NULL,
  difficulty_factors TEXT NULL,
  reward_text  VARCHAR(300) NULL,
  area_geojson TEXT NOT NULL,
  status       VARCHAR(32) NOT NULL DEFAULT 'open',
  expires_at   DATETIME NULL,
  verification_method TEXT NULL,
  registration_closed TINYINT(1) NOT NULL DEFAULT 0,
  created_at   DATETIME NOT NULL,
  updated_at   DATETIME NOT NULL,
  PRIMARY KEY (id),
  KEY idx_requests_quest_kind (quest_kind, updated_at, id),
  KEY idx_requests_status (status),
  KEY idx_requests_user (user_id),
  CONSTRAINT fk_requests_user FOREIGN KEY (user_id) REFERENCES users (id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

CREATE TABLE IF NOT EXISTS assignments (
  id         BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
  request_id BIGINT UNSIGNED NOT NULL,
  user_id    BIGINT UNSIGNED NOT NULL,
  daily_topic_id VARCHAR(32) NULL,
  status     VARCHAR(32) NOT NULL DEFAULT 'joined',
  created_at DATETIME NOT NULL,
  updated_at DATETIME NOT NULL,
  PRIMARY KEY (id),
  UNIQUE KEY uq_assignments_pair (request_id, user_id),
  KEY idx_assignments_request (request_id),
  CONSTRAINT fk_assignments_request FOREIGN KEY (request_id) REFERENCES requests (id) ON DELETE CASCADE,
  CONSTRAINT fk_assignments_user FOREIGN KEY (user_id) REFERENCES users (id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

CREATE TABLE IF NOT EXISTS assignment_changesets (
  id            BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
  assignment_id BIGINT UNSIGNED NOT NULL,
  changeset_id  BIGINT NOT NULL,
  created_at    DATETIME NOT NULL,
  PRIMARY KEY (id),
  UNIQUE KEY uq_assignment_changeset (assignment_id, changeset_id),
  CONSTRAINT fk_changesets_assignment FOREIGN KEY (assignment_id) REFERENCES assignments (id) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

CREATE TABLE IF NOT EXISTS review_events (
  id            BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
  request_id    BIGINT UNSIGNED NOT NULL,
  assignment_id BIGINT UNSIGNED NULL,
  actor_user_id BIGINT UNSIGNED NOT NULL,
  event_type    VARCHAR(32) NOT NULL,
  comment       TEXT NULL,
  created_at    DATETIME NOT NULL,
  PRIMARY KEY (id),
  KEY idx_events_request (request_id, created_at),
  CONSTRAINT fk_events_request FOREIGN KEY (request_id) REFERENCES requests (id) ON DELETE CASCADE,
  CONSTRAINT fk_events_actor FOREIGN KEY (actor_user_id) REFERENCES users (id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

-- 依頼または成果へのいいね（いずれか一方のみ指定）
CREATE TABLE IF NOT EXISTS likes (
  request_id BIGINT UNSIGNED NULL,
  assignment_id BIGINT UNSIGNED NULL,
  user_id BIGINT UNSIGNED NOT NULL,
  created_at DATETIME NOT NULL,
  CONSTRAINT chk_likes_target CHECK ((request_id IS NOT NULL) <> (assignment_id IS NOT NULL)),
  UNIQUE KEY uq_likes_request_user (request_id, user_id),
  UNIQUE KEY uq_likes_assignment_user (assignment_id, user_id),
  KEY idx_likes_user (user_id),
  CONSTRAINT fk_unified_likes_request FOREIGN KEY (request_id) REFERENCES requests (id) ON DELETE CASCADE,
  CONSTRAINT fk_unified_likes_assignment FOREIGN KEY (assignment_id) REFERENCES assignments (id) ON DELETE CASCADE,
  CONSTRAINT fk_unified_likes_user FOREIGN KEY (user_id) REFERENCES users (id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

-- External facility submissions (issue #9).
CREATE TABLE IF NOT EXISTS submissions (
  id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
  user_id BIGINT UNSIGNED,
  source_app VARCHAR(64) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  external_id VARCHAR(128) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  anonymous_external_id VARCHAR(128) CHARACTER SET ascii COLLATE ascii_bin,
  latitude DOUBLE NOT NULL,
  longitude DOUBLE NOT NULL,
  name VARCHAR(120) NOT NULL,
  tags TEXT NOT NULL,
  source_info TEXT NOT NULL,
  status VARCHAR(24) NOT NULL,
  request_id BIGINT UNSIGNED UNIQUE,
  quest_request_id BIGINT UNSIGNED,
  osm_type VARCHAR(8),
  osm_id BIGINT,
  changeset_id BIGINT,
  review_comment TEXT,
  version INTEGER NOT NULL DEFAULT 1,
  created_at DATETIME NOT NULL,
  updated_at DATETIME NOT NULL,
  UNIQUE (user_id, source_app, external_id),
  UNIQUE (source_app, anonymous_external_id),
  FOREIGN KEY (quest_request_id) REFERENCES requests(id),
  FOREIGN KEY (user_id) REFERENCES users(id),
  FOREIGN KEY (request_id) REFERENCES requests(id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

CREATE TABLE IF NOT EXISTS submission_events (
  id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
  submission_id BIGINT UNSIGNED NOT NULL,
  actor_user_id BIGINT UNSIGNED NOT NULL,
  action VARCHAR(24) NOT NULL,
  comment TEXT,
  created_at DATETIME NOT NULL,
  KEY idx_submission_events_sender (actor_user_id, action, created_at),
  FOREIGN KEY (submission_id) REFERENCES submissions(id),
  FOREIGN KEY (actor_user_id) REFERENCES users(id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

CREATE TABLE IF NOT EXISTS submission_mappings (
  source_app VARCHAR(64) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  external_id VARCHAR(128) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  receipt_id BIGINT NOT NULL,
  osm_type VARCHAR(8),
  osm_id BIGINT,
  version BIGINT NOT NULL,
  PRIMARY KEY (source_app, external_id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

CREATE TABLE IF NOT EXISTS submission_mapping_history (
  source_app VARCHAR(64) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  external_id VARCHAR(128) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  version BIGINT NOT NULL,
  osm_type VARCHAR(8),
  osm_id BIGINT,
  actor_user_id BIGINT,
  reason TEXT,
  created_at DATETIME NOT NULL,
  PRIMARY KEY (source_app, external_id, version)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;
CREATE TABLE IF NOT EXISTS request_regions (
  request_id BIGINT UNSIGNED NOT NULL,
  region_code VARCHAR(16) NOT NULL,
  PRIMARY KEY (request_id, region_code),
  KEY idx_request_regions_code (region_code, request_id),
  CONSTRAINT fk_request_regions_request FOREIGN KEY (request_id) REFERENCES requests (id) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

CREATE TABLE IF NOT EXISTS quest_templates (
  id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
  quest_kind VARCHAR(16) NOT NULL,
  title VARCHAR(120) NOT NULL,
  description TEXT NOT NULL,
  category VARCHAR(40) NOT NULL,
  difficulty VARCHAR(16) NULL,
  verification_method TEXT NOT NULL,
  enabled TINYINT(1) NOT NULL DEFAULT 0
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

CREATE TABLE IF NOT EXISTS quest_occurrences (
  template_id BIGINT UNSIGNED NOT NULL,
  period_key VARCHAR(24) NOT NULL,
  request_id BIGINT UNSIGNED NULL,
  PRIMARY KEY (template_id, period_key),
  UNIQUE KEY uq_quest_occurrences_request (request_id),
  FOREIGN KEY (template_id) REFERENCES quest_templates (id),
  FOREIGN KEY (request_id) REFERENCES requests (id) ON DELETE SET NULL
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

CREATE TABLE IF NOT EXISTS daily_quest_days (
  period_key VARCHAR(24) NOT NULL PRIMARY KEY,
  request_id BIGINT UNSIGNED UNIQUE,
  topics TEXT NOT NULL,
  finalized_at DATETIME NULL,
  FOREIGN KEY (request_id) REFERENCES requests (id) ON DELETE SET NULL
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;
