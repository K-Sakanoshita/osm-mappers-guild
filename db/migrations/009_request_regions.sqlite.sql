CREATE TABLE IF NOT EXISTS request_regions (
  request_id INTEGER NOT NULL REFERENCES requests (id) ON DELETE CASCADE,
  region_code TEXT NOT NULL,
  PRIMARY KEY (request_id, region_code)
);
CREATE INDEX IF NOT EXISTS idx_request_regions_code ON request_regions (region_code, request_id);
