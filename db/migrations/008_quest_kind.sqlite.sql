ALTER TABLE requests ADD COLUMN quest_kind VARCHAR(16) NOT NULL DEFAULT 'single';
CREATE INDEX idx_requests_quest_kind ON requests (quest_kind, updated_at, id);
