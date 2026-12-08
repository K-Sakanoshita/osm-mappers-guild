ALTER TABLE users ADD COLUMN guild_name VARCHAR(40) CHARACTER SET utf8mb4 COLLATE utf8mb4_bin NULL;
ALTER TABLE users ADD COLUMN guild_name_updated_at DATETIME NULL;
CREATE INDEX idx_users_guild_name ON users (guild_name);
