import { Hono } from 'hono/tiny';
import { fail, jsonObject } from '../http';
import { requireAccess } from '../services/auth';
import { notificationSettings } from '../services/notifications';
import { sendTelegram, telegram, TELEGRAM_MODES, validTelegramChat, validTelegramToken, type TelegramMode } from '../services/telegram-api';
import { botCommands } from '../services/telegram-bot';
import { token } from '../crypto';
import type { App } from '../types';

const notifications = new Hono<App>();
notifications.use('*', async (c, next) => { requireAccess(c, 'webhook'); await next(); });

notifications.get('/', async c => {
  const row = await notificationSettings(c.env.DB, c.get('principal').userId);
  return c.json({ webhookSigned: !!row?.webhook_secret, telegramEnabled: !!row?.telegram_enabled,
    telegramChatId: row?.telegram_chat_id ?? '', telegramTokenSet: !!row?.telegram_bot_token,
    telegramMode: row?.telegram_mode ?? 'smart', telegramWebhookActive: row?.telegram_webhook_active === 1,
    telegramAlertEnabled: c.get('principal').roles.includes('emperor') && !!row?.telegram_alert_enabled });
});

notifications.post('/', async c => {
  const { telegramEnabled, telegramChatId, telegramBotToken, webhookSecret, telegramMode, telegramAlertEnabled } = await jsonObject(c.req.raw);
  if (typeof telegramEnabled !== 'boolean' || typeof telegramChatId !== 'string' || (telegramChatId !== '' && !validTelegramChat(telegramChatId)) ||
      (telegramBotToken != null && (typeof telegramBotToken !== 'string' || !validTelegramToken(telegramBotToken))) ||
      (webhookSecret != null && (typeof webhookSecret !== 'string' || !webhookSecret || webhookSecret.length > 512)) ||
      (telegramMode !== undefined && !TELEGRAM_MODES.includes(telegramMode as TelegramMode)) ||
      (telegramAlertEnabled !== undefined && typeof telegramAlertEnabled !== 'boolean')) {
    fail(400, 'Invalid notification settings');
  }
  const userId = c.get('principal').userId;
  if (telegramAlertEnabled !== undefined) requireAccess(c, 'admin');
  const db = c.env.DB;
  const result = await db.prepare(`INSERT INTO user_notification (user_id, webhook_secret, telegram_enabled, telegram_chat_id, telegram_bot_token, telegram_mode, telegram_alert_enabled)
    SELECT ?1, ?2, ?3, ?4, ?5, coalesce(?8, 'smart'), coalesce(?9, 0) WHERE (?3 = 0 AND coalesce(?9, 0) = 0) OR (?4 <> '' AND coalesce(CASE WHEN ?6 THEN ?5 ELSE
      (SELECT telegram_bot_token FROM user_notification WHERE user_id = ?1) END, '') <> '')
    ON CONFLICT(user_id) DO UPDATE SET webhook_secret = CASE WHEN ?7 THEN excluded.webhook_secret ELSE webhook_secret END,
    telegram_enabled = excluded.telegram_enabled, telegram_chat_id = excluded.telegram_chat_id,
    telegram_bot_token = CASE WHEN ?6 THEN excluded.telegram_bot_token ELSE telegram_bot_token END,
    telegram_mode = coalesce(?8, telegram_mode), telegram_alert_enabled = coalesce(?9, telegram_alert_enabled)
    WHERE telegram_webhook_active = 0 OR (telegram_chat_id IS ?4 AND (?6 = 0 OR telegram_bot_token IS ?5)) RETURNING user_id`)
    .bind(userId, webhookSecret ?? null, Number(telegramEnabled), telegramChatId, telegramBotToken ?? null,
      Number(telegramBotToken !== undefined), Number(webhookSecret !== undefined), telegramMode ?? null,
      telegramAlertEnabled === undefined ? null : Number(telegramAlertEnabled)).first();
  if (!result) fail(400, 'Telegram requires a chat ID and bot token. Disable the webhook before changing credentials.');
  return c.json({ success: true });
});

notifications.post('/telegram/test', async c => {
  const row = await notificationSettings(c.env.DB, c.get('principal').userId);
  if (!row?.telegram_bot_token || !await sendTelegram(row.telegram_bot_token, row.telegram_chat_id, 'SumiMail 测试通知 · 849217')) {
    fail(400, 'Failed to send Telegram test');
  }
  return c.json({ success: true });
});

notifications.post('/telegram/webhook', async c => {
  const url = new URL(c.req.url);
  if (url.protocol !== 'https:') fail(400, 'Telegram webhook registration requires HTTPS');
  const owner = c.get('principal').userId;
  const db = c.env.DB;
  const row = await notificationSettings(db, owner);
  if (!row?.telegram_bot_token || !validTelegramChat(row.telegram_chat_id)) fail(400, 'Save a Telegram bot token and chat ID first');
  const secret = row.telegram_webhook_secret ?? token(32);
  const reserved = await db.prepare(`UPDATE user_notification SET telegram_webhook_active = 2, telegram_webhook_secret = ?
    WHERE user_id = ? AND telegram_bot_token = ? AND telegram_chat_id = ? AND telegram_webhook_active IN (0, 1)
    AND NOT EXISTS (SELECT 1 FROM user_notification WHERE telegram_bot_token = ? AND user_id <> ? AND telegram_webhook_active <> 0)
    RETURNING user_id`).bind(secret, owner, row.telegram_bot_token, row.telegram_chat_id, row.telegram_bot_token, owner).first();
  if (!reserved) fail(409, 'The bot is in use or its settings changed');
  let active = row.telegram_webhook_active === 1;
  try {
    if (!await telegram(row.telegram_bot_token, 'setMyCommands', { commands: botCommands }) ||
        !await telegram(row.telegram_bot_token, 'setWebhook', {
          url: url.origin + '/api/v2/telegram/webhook/' + encodeURIComponent(owner), secret_token: secret,
          allowed_updates: ['message', 'callback_query'],
        })) fail(502, 'Telegram webhook registration failed');
    active = true;
  } finally {
    await db.prepare('UPDATE user_notification SET telegram_webhook_active = ? WHERE user_id = ? AND telegram_webhook_secret = ? AND telegram_webhook_active = 2')
      .bind(Number(active), owner, secret).run();
  }
  return c.json({ telegramWebhookActive: true });
});

notifications.delete('/telegram/webhook', async c => {
  const db = c.env.DB;
  const owner = c.get('principal').userId;
  const row = await notificationSettings(db, owner);
  if (row?.telegram_webhook_active === 2) fail(409, 'Webhook registration is in progress');
  if (row?.telegram_webhook_active === 1 && row.telegram_bot_token) {
    const reserved = await db.prepare('UPDATE user_notification SET telegram_webhook_active = 2 WHERE user_id = ? AND telegram_webhook_active = 1 RETURNING user_id')
      .bind(owner).first();
    if (!reserved) fail(409, 'The webhook state changed');
    const ok = await telegram(row.telegram_bot_token, 'deleteWebhook', { drop_pending_updates: true });
    await db.prepare('UPDATE user_notification SET telegram_webhook_active = ?, telegram_webhook_secret = CASE WHEN ? THEN NULL ELSE telegram_webhook_secret END WHERE user_id = ?')
      .bind(Number(!ok), Number(ok), owner).run();
    if (!ok) fail(502, 'Telegram webhook removal failed');
  }
  return c.json({ telegramWebhookActive: false });
});

export { notifications };
