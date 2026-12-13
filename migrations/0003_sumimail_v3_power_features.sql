ALTER TABLE email ADD COLUMN favorite INTEGER NOT NULL DEFAULT 0;
ALTER TABLE email ADD COLUMN pinned INTEGER NOT NULL DEFAULT 0;
ALTER TABLE email ADD COLUMN tags_json TEXT NOT NULL DEFAULT '[]';
ALTER TABLE email ADD COLUMN group_name TEXT NOT NULL DEFAULT '';
ALTER TABLE message ADD COLUMN deleted_at INTEGER;
ALTER TABLE message ADD COLUMN has_original INTEGER NOT NULL DEFAULT 0;

CREATE INDEX IF NOT EXISTS sumimail_message_deleted_at ON message(deleted_at) WHERE deleted_at IS NOT NULL;
CREATE TABLE IF NOT EXISTS mail_asset_gc (
  message_id TEXT PRIMARY KEY NOT NULL,
  attachment_count INTEGER NOT NULL
);

-- The same transaction queues assets for direct deletes and mailbox/account cascades.
CREATE TRIGGER IF NOT EXISTS sumimail_queue_mail_assets AFTER DELETE ON message
WHEN OLD.has_original = 1
BEGIN
  INSERT OR REPLACE INTO mail_asset_gc (message_id, attachment_count)
  VALUES (OLD.id, min(8, coalesce(json_array_length(OLD.attachments_json), 0)));
END;
