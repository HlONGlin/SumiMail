import { Hono } from 'hono/tiny';
import { fail, jsonObject } from '../http';
import { requireAccess } from '../services/auth';
import { notificationSettings, sendTelegram, validTelegramChat, validTelegramToken } from '../services/notifications';
import type { App } from '../types';

const notifications = new Hono<App>();
notifications.use('*', async (c, next) => { requireAccess(c, 'webhook'); await next(); });

notifications.get('/', async c => {
  const row = await notificationSettings(c.env.DB, c.get('principal').userId);
  return c.json({ webhookSigned: !!row?.webhook_secret, telegramEnabled: !!row?.telegram_enabled,
    telegramChatId: row?.telegram_chat_id ?? '', telegramTokenSet: !!row?.telegram_bot_token });
});

notifications.post('/', async c => {
  const { telegramEnabled, telegramChatId, telegramBotToken, webhookSecret } = await jsonObject(c.req.raw);
  if (typeof telegramEnabled !== 'boolean' || typeof telegramChatId !== 'string' || (telegramChatId !== '' && !validTelegramChat(telegramChatId)) ||
      (telegramBotToken != null && (typeof telegramBotToken !== 'string' || !validTelegramToken(telegramBotToken))) ||
      (webhookSecret != null && (typeof webhookSecret !== 'string' || !webhookSecret || webhookSecret.length > 512))) {
    fail(400, 'Invalid notification settings');
  }
  const userId = c.get('principal').userId;
  const db = c.env.DB;
  const result = await db.prepare(`INSERT INTO user_notification (user_id, webhook_secret, telegram_enabled, telegram_chat_id, telegram_bot_token)
    SELECT ?1, ?2, ?3, ?4, ?5 WHERE ?3 = 0 OR (?4 <> '' AND coalesce(CASE WHEN ?6 THEN ?5 ELSE
      (SELECT telegram_bot_token FROM user_notification WHERE user_id = ?1) END, '') <> '')
    ON CONFLICT(user_id) DO UPDATE SET webhook_secret = CASE WHEN ?7 THEN excluded.webhook_secret ELSE webhook_secret END,
    telegram_enabled = excluded.telegram_enabled, telegram_chat_id = excluded.telegram_chat_id,
    telegram_bot_token = CASE WHEN ?6 THEN excluded.telegram_bot_token ELSE telegram_bot_token END RETURNING user_id`)
    .bind(userId, webhookSecret ?? null, Number(telegramEnabled), telegramChatId, telegramBotToken ?? null,
      Number(telegramBotToken !== undefined), Number(webhookSecret !== undefined)).first();
  if (!result) fail(400, 'An enabled Telegram notification requires a chat ID and bot token');
  return c.json({ success: true });
});

notifications.post('/telegram/test', async c => {
  const row = await notificationSettings(c.env.DB, c.get('principal').userId);
  if (!row?.telegram_bot_token || !await sendTelegram(row.telegram_bot_token, row.telegram_chat_id, 'SumiMail 测试通知 · 849217')) {
    fail(400, 'Failed to send Telegram test');
  }
  return c.json({ success: true });
});

export { notifications };
