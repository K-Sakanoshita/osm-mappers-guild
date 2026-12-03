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

INSERT IGNORE INTO submission_mappings (source_app, external_id, receipt_id, osm_type, osm_id, version)
SELECT source_app, anonymous_external_id, id, osm_type, osm_id, 1 FROM submissions
WHERE anonymous_external_id IS NOT NULL AND status = 'completed' AND osm_type IN ('node','way','relation') AND osm_id > 0;

INSERT IGNORE INTO submission_mapping_history (source_app, external_id, version, osm_type, osm_id, created_at)
SELECT source_app, anonymous_external_id, 1, osm_type, osm_id, updated_at FROM submissions
WHERE anonymous_external_id IS NOT NULL AND status = 'completed' AND osm_type IN ('node','way','relation') AND osm_id > 0;
