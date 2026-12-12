ALTER TABLE user ADD COLUMN auth_revision TEXT;
ALTER TABLE email ADD COLUMN note TEXT;
ALTER TABLE message ADD COLUMN attachments_json TEXT;
CREATE TABLE IF NOT EXISTS user_notification (
  user_id TEXT PRIMARY KEY NOT NULL REFERENCES user(id) ON DELETE CASCADE,
  webhook_secret TEXT,
  telegram_enabled INTEGER NOT NULL DEFAULT 0,
  telegram_chat_id TEXT NOT NULL DEFAULT '',
  telegram_bot_token TEXT
);
