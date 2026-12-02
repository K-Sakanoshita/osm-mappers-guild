-- Apply only if SHOW COLUMNS FROM requests LIKE 'registration_closed' returns no rows.
ALTER TABLE requests ADD COLUMN registration_closed TINYINT(1) NOT NULL DEFAULT 0;
