CREATE TABLE IF NOT EXISTS request_regions (
  request_id BIGINT UNSIGNED NOT NULL,
  region_code VARCHAR(16) NOT NULL,
  PRIMARY KEY (request_id, region_code),
  KEY idx_request_regions_code (region_code, request_id),
  CONSTRAINT fk_request_regions_request FOREIGN KEY (request_id) REFERENCES requests (id) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;
