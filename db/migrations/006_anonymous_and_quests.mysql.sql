ALTER TABLE submissions
  MODIFY user_id BIGINT UNSIGNED NULL,
  ADD COLUMN anonymous_external_id VARCHAR(128) CHARACTER SET ascii COLLATE ascii_bin,
  ADD COLUMN quest_request_id BIGINT UNSIGNED,
  ADD UNIQUE (source_app, anonymous_external_id),
  ADD FOREIGN KEY (quest_request_id) REFERENCES requests(id);
