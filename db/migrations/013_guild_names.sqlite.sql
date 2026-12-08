ALTER TABLE users ADD COLUMN guild_name TEXT NULL;
ALTER TABLE users ADD COLUMN guild_name_updated_at TEXT NULL;
CREATE INDEX idx_users_guild_name ON users (guild_name);
