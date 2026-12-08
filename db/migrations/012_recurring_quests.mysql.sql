ALTER TABLE requests ADD COLUMN expires_at DATETIME NULL;
ALTER TABLE requests ADD COLUMN verification_method TEXT NULL;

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
