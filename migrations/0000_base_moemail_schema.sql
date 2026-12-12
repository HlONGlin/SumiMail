-- Final MoeMail schema after Drizzle 0018. Use this baseline for fresh databases.
CREATE TABLE IF NOT EXISTS user (
  id TEXT PRIMARY KEY NOT NULL, name TEXT, email TEXT, emailVerified INTEGER,
  image TEXT, username TEXT, password TEXT
);
CREATE UNIQUE INDEX IF NOT EXISTS user_email_unique ON user (email);
CREATE UNIQUE INDEX IF NOT EXISTS user_username_unique ON user (username);
CREATE TABLE IF NOT EXISTS account (
  userId TEXT NOT NULL REFERENCES user(id) ON DELETE CASCADE,
  type TEXT NOT NULL, provider TEXT NOT NULL, providerAccountId TEXT NOT NULL,
  refresh_token TEXT, access_token TEXT, expires_at INTEGER, token_type TEXT,
  scope TEXT, id_token TEXT, session_state TEXT,
  PRIMARY KEY (provider, providerAccountId)
);
CREATE INDEX IF NOT EXISTS account_user_id_idx ON account (userId);
CREATE TABLE IF NOT EXISTS email (
  id TEXT PRIMARY KEY NOT NULL, address TEXT NOT NULL,
  userId TEXT REFERENCES user(id) ON DELETE CASCADE,
  created_at INTEGER NOT NULL, expires_at INTEGER NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS email_address_unique ON email(address);
CREATE INDEX IF NOT EXISTS email_expires_at_idx ON email(expires_at);
CREATE INDEX IF NOT EXISTS email_user_id_idx ON email(userId);
CREATE INDEX IF NOT EXISTS email_address_lower_idx ON email(LOWER(address));
CREATE TABLE IF NOT EXISTS message (
  id TEXT PRIMARY KEY NOT NULL,
  emailId TEXT NOT NULL REFERENCES email(id) ON DELETE CASCADE,
  from_address TEXT, to_address TEXT, subject TEXT NOT NULL, content TEXT NOT NULL,
  html TEXT, type TEXT, received_at INTEGER NOT NULL, sent_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS message_email_id_idx ON message(emailId);
CREATE INDEX IF NOT EXISTS message_email_id_received_at_type_idx ON message(emailId, received_at, type);
CREATE TABLE IF NOT EXISTS webhook (
  id TEXT PRIMARY KEY NOT NULL,
  user_id TEXT NOT NULL REFERENCES user(id) ON DELETE CASCADE,
  url TEXT NOT NULL, enabled INTEGER NOT NULL DEFAULT 1,
  created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS webhook_user_id_idx ON webhook(user_id);
CREATE TABLE IF NOT EXISTS role (
  id TEXT PRIMARY KEY NOT NULL, name TEXT NOT NULL, description TEXT,
  created_at INTEGER, updated_at INTEGER
);
CREATE TABLE IF NOT EXISTS user_role (
  user_id TEXT NOT NULL REFERENCES user(id) ON DELETE CASCADE,
  role_id TEXT NOT NULL REFERENCES role(id) ON DELETE CASCADE, created_at INTEGER,
  PRIMARY KEY (user_id, role_id)
);
CREATE INDEX IF NOT EXISTS user_role_user_id_idx ON user_role(user_id);
CREATE TABLE IF NOT EXISTS api_keys (
  id TEXT PRIMARY KEY NOT NULL, user_id TEXT NOT NULL REFERENCES user(id),
  name TEXT NOT NULL, key TEXT NOT NULL, created_at INTEGER, expires_at INTEGER,
  enabled INTEGER NOT NULL DEFAULT 1
);
CREATE UNIQUE INDEX IF NOT EXISTS api_keys_key_unique ON api_keys(key);
CREATE UNIQUE INDEX IF NOT EXISTS name_user_id_unique ON api_keys(name, user_id);
CREATE INDEX IF NOT EXISTS api_keys_user_id_idx ON api_keys(user_id);
CREATE TABLE IF NOT EXISTS email_share (
  id TEXT PRIMARY KEY NOT NULL, email_id TEXT NOT NULL REFERENCES email(id) ON DELETE CASCADE,
  token TEXT NOT NULL, created_at INTEGER NOT NULL, expires_at INTEGER
);
CREATE UNIQUE INDEX IF NOT EXISTS email_share_token_unique ON email_share(token);
CREATE INDEX IF NOT EXISTS email_share_email_id_idx ON email_share(email_id);
CREATE INDEX IF NOT EXISTS email_share_token_idx ON email_share(token);
CREATE TABLE IF NOT EXISTS message_share (
  id TEXT PRIMARY KEY NOT NULL, message_id TEXT NOT NULL REFERENCES message(id) ON DELETE CASCADE,
  token TEXT NOT NULL, created_at INTEGER NOT NULL, expires_at INTEGER
);
CREATE UNIQUE INDEX IF NOT EXISTS message_share_token_unique ON message_share(token);
CREATE INDEX IF NOT EXISTS message_share_message_id_idx ON message_share(message_id);
CREATE INDEX IF NOT EXISTS message_share_token_idx ON message_share(token);
