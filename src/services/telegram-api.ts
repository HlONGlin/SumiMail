import type { Env } from '../types';

export const TELEGRAM_MODES = ['smart', 'otp', 'all', 'off'] as const;
export type TelegramMode = typeof TELEGRAM_MODES[number];
export const validTelegramToken = (value: string) => /^\d{1,20}:[A-Za-z0-9_-]{20,100}$/.test(value);
export const validTelegramChat = (value: string) => /^-?\d{1,20}$/.test(value);

export async function telegram(token: string, method: string, data: Record<string, unknown>) {
  if (!validTelegramToken(token)) return false;
  let result: Response;
  try {
    result = await fetch('https://api.telegram.org/bot' + token + '/' + method, {
      method: 'POST', redirect: 'error', signal: AbortSignal.timeout(5000),
      headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(data),
    });
  } catch (error) {
    const detail = (error instanceof Error ? `${error.name}: ${error.message}` : String(error)).replace(/bot\d+:[A-Za-z0-9_-]+/g, 'bot[REDACTED]');
    console.error('Telegram API request failed', method, detail);
    return false;
  }
  const payload = await result.json<{ ok?: boolean; description?: string }>().catch(() => null);
  if (!result.ok || payload?.ok !== true) {
    console.error('Telegram API error', method, result.status, payload?.description ?? '');
    return false;
  }
  return true;
}

export type Button = { text: string; callback_data: string } | { text: string; url: string };
export function sendTelegram(bot: string, chat: string, text: string, buttons: Button[][] = []) {
  if (!validTelegramChat(chat)) return Promise.resolve(false);
  return telegram(bot, 'sendMessage', {
    chat_id: chat, text, parse_mode: 'HTML', link_preview_options: { is_disabled: true },
    ...(buttons.length ? { reply_markup: { inline_keyboard: buttons } } : {}),
  });
}

const escaped: Record<string, string> = { '&': '&amp;', '<': '&lt;', '>': '&gt;' };
export const clip = (value: string, limit: number) => value.slice(0, limit).replace(/[\p{Surrogate}]/gu, '�');
export const html = (value: unknown, limit = 512) => clip(String(value ?? ''), limit).replace(/[&<>]/g, char => escaped[char]);
export const code = (value: unknown) => '<code>' + html(value) + '</code>';

export async function telegramAlerts(env: Env, text: string) {
  const { results } = await env.DB.prepare(`SELECT telegram_chat_id chat, telegram_bot_token bot FROM user_notification n
    WHERE telegram_alert_enabled = 1 AND telegram_bot_token IS NOT NULL AND EXISTS (
      SELECT 1 FROM user_role ur JOIN role r ON ur.role_id = r.id WHERE ur.user_id = n.user_id AND r.name = 'emperor'
    ) LIMIT 25`).all<{ chat: string; bot: string }>();
  await Promise.all(results.map(({ chat, bot }) => sendTelegram(bot, chat, text)));
}
