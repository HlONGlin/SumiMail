ALTER TABLE message ADD COLUMN otp_code TEXT;
ALTER TABLE message ADD COLUMN verify_link TEXT;
ALTER TABLE message ADD COLUMN is_read INTEGER NOT NULL DEFAULT 0;
CREATE INDEX IF NOT EXISTS sumimail_email_owner_age ON email(userId, created_at DESC, id DESC);
CREATE INDEX IF NOT EXISTS sumimail_email_owner_expiry ON email(userId, expires_at);
CREATE INDEX IF NOT EXISTS sumimail_message_inbox_age ON message(emailId, received_at DESC, id DESC);
CREATE INDEX IF NOT EXISTS sumimail_message_inbox_unread ON message(emailId, is_read, received_at DESC, id DESC) WHERE type IS NOT 'sent';
CREATE INDEX IF NOT EXISTS sumimail_message_inbox_otp ON message(emailId, received_at DESC, id DESC)
  WHERE type IS NOT 'sent' AND (otp_code IS NOT NULL OR verify_link IS NOT NULL);
