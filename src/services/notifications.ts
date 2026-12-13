import type { Env } from '../types';
import { deliverWebhook, type WebhookMessage } from './webhook';
import { code, html, sendTelegram, type TelegramMode } from './telegram-api';
import { keyboard, mailButtons } from './telegram-buttons';

export interface NotificationRow {
  webhook_secret: string | null;
  telegram_enabled: number;
  telegram_chat_id: string;
  telegram_bot_token: string | null;
  telegram_mode: TelegramMode;
  telegram_webhook_secret: string | null;
  telegram_webhook_active: number;
  telegram_alert_enabled: number;
}

export function notificationSettings(db: D1Database, userId: string) {
  return db.prepare('SELECT * FROM user_notification WHERE user_id = ?')
    .bind(userId).first<NotificationRow>();
}

export async function notify(env: Env, owner: string, message: WebhookMessage, otp: string | null,
  verifyLink: string | null, important: boolean, whitelisted: boolean) {
  const db = env.DB;
  const permitted = await db.prepare("SELECT 1 FROM user_role ur JOIN role r ON r.id = ur.role_id WHERE ur.user_id = ? AND r.name IN ('knight','duke','emperor') LIMIT 1").bind(owner).first();
  if (!permitted) return;
  const [settings, url] = await Promise.all([
    notificationSettings(db, owner),
    db.prepare('SELECT url FROM webhook WHERE user_id = ? AND enabled = 1 ORDER BY created_at, id LIMIT 1').bind(owner).first<string>('url'),
  ]);
  await Promise.all([
    url && deliverWebhook(url, message, settings?.webhook_secret).then(ok => { if (!ok) console.error('Webhook delivery failed'); }),
    settings?.telegram_enabled && settings.telegram_bot_token && settings.telegram_mode !== 'off' &&
      (whitelisted || !!otp || settings.telegram_mode === 'all' || settings.telegram_mode === 'smart' && important) &&
      push(env, owner, settings, message, otp, verifyLink),
  ]);
}

async function push(env: Env, owner: string, settings: NotificationRow, message: WebhookMessage, otp: string | null, link: string | null) {
  const text = [html(message.fromAddress), code(message.toAddress), '<b>' + html(message.subject) + '</b>', otp ? '验证码 ' + code(otp) : '']
    .filter(Boolean).join('\n');
  const rows = mailButtons(message.messageId, message.emailId, link, env.SITE_ORIGIN);
  const buttons = await keyboard(env, owner, settings.telegram_webhook_active === 1 ? rows : rows.filter(row => row.every(([, value]) => !Array.isArray(value))));
  if (!await sendTelegram(settings.telegram_bot_token!, settings.telegram_chat_id, text, buttons)) console.error('Telegram delivery failed');
}
