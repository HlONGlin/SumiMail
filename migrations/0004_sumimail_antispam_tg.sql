CREATE TABLE mail_filter_rule (
  id TEXT PRIMARY KEY NOT NULL,
  user_id TEXT REFERENCES user(id) ON DELETE CASCADE,
  action TEXT NOT NULL CHECK (action IN ('allow', 'block')),
  match_type TEXT NOT NULL CHECK (match_type IN ('sender', 'domain', 'subject')),
  pattern TEXT NOT NULL,
  hit_count INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS sumimail_filter_owner ON mail_filter_rule(user_id, action, match_type);
CREATE UNIQUE INDEX sumimail_filter_unique ON mail_filter_rule(coalesce(user_id, ''), action, match_type, pattern);

ALTER TABLE user_notification ADD COLUMN telegram_mode TEXT NOT NULL DEFAULT 'smart';
ALTER TABLE user_notification ADD COLUMN telegram_webhook_secret TEXT;
ALTER TABLE user_notification ADD COLUMN telegram_webhook_active INTEGER NOT NULL DEFAULT 0;
ALTER TABLE user_notification ADD COLUMN telegram_alert_enabled INTEGER NOT NULL DEFAULT 0;
CREATE UNIQUE INDEX sumimail_active_telegram_bot ON user_notification(telegram_bot_token)
WHERE telegram_webhook_active <> 0 AND telegram_bot_token IS NOT NULL;

CREATE TABLE telegram_action (
  id TEXT PRIMARY KEY NOT NULL,
  user_id TEXT NOT NULL REFERENCES user(id) ON DELETE CASCADE,
  payload TEXT NOT NULL,
  expires_at INTEGER NOT NULL
);
CREATE INDEX sumimail_telegram_action_expiry ON telegram_action(expires_at);

CREATE TABLE telegram_update (
  user_id TEXT NOT NULL REFERENCES user(id) ON DELETE CASCADE,
  secret_digest TEXT NOT NULL,
  update_id INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  PRIMARY KEY (user_id, secret_digest, update_id)
);
CREATE INDEX sumimail_telegram_update_expiry ON telegram_update(expires_at);
