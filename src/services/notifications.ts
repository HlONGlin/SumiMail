import type { Env } from '../types';
import { deliverWebhook, type WebhookMessage } from './webhook';

export interface NotificationRow {
  webhook_secret: string | null;
  telegram_enabled: number;
  telegram_chat_id: string;
  telegram_bot_token: string | null;
}

export function notificationSettings(db: D1Database, userId: string) {
  return db.prepare('SELECT webhook_secret, telegram_enabled, telegram_chat_id, telegram_bot_token FROM user_notification WHERE user_id = ?')
    .bind(userId).first<NotificationRow>();
}

export const validTelegramToken = (value: string) => /^\d{1,20}:[A-Za-z0-9_-]{20,100}$/.test(value);
export const validTelegramChat = (value: string) => /^-?\d{1,20}$/.test(value);

export async function sendTelegram(token: string, chatId: string, text: string) {
  if (!validTelegramToken(token) || !validTelegramChat(chatId)) return false;
  const result = await fetch('https://api.telegram.org/bot' + token + '/sendMessage', {
    method: 'POST', redirect: 'error', signal: AbortSignal.timeout(5000),
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ chat_id: chatId, text, link_preview_options: { is_disabled: true } }),
  }).catch(() => null);
  return result?.ok && (await result.json<{ ok: boolean }>().catch(() => null))?.ok === true;
}

export async function notify(env: Env, owner: string, message: WebhookMessage, otp: string | null) {
  const db = env.DB;
  const permitted = await db.prepare("SELECT 1 FROM user_role ur JOIN role r ON r.id = ur.role_id WHERE ur.user_id = ? AND r.name IN ('knight','duke','emperor') LIMIT 1").bind(owner).first();
  if (!permitted) return;
  const [settings, url] = await Promise.all([
    notificationSettings(db, owner),
    db.prepare('SELECT url FROM webhook WHERE user_id = ? AND enabled = 1 ORDER BY created_at, id LIMIT 1').bind(owner).first<string>('url'),
  ]);
  await Promise.all([
    url && deliverWebhook(url, message, settings?.webhook_secret).then(ok => { if (!ok) console.error('Webhook delivery failed'); }),
    otp && settings?.telegram_enabled && settings.telegram_bot_token && sendTelegram(settings.telegram_bot_token, settings.telegram_chat_id,
      [message.toAddress, message.fromAddress, message.subject.slice(0, 512), otp].join('\n')).then(ok => { if (!ok) console.error('Telegram delivery failed'); }),
  ]);
}
