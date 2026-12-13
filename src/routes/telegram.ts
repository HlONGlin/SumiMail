import { Hono } from 'hono/tiny';
import { HTTPException } from 'hono/http-exception';
import { b64, sha256 } from '../crypto';
import { jsonObject } from '../http';
import { clientIp, rateLimit } from '../security';
import { ROLE_SQL, rolesFromSql } from '../services/auth';
import type { NotificationRow } from '../services/notifications';
import { telegram } from '../services/telegram-api';
import { runBot, type TelegramSession } from '../services/telegram-bot';
import { telegramAction, type Target } from '../services/telegram-buttons';
import type { App, Principal } from '../types';

type Chat = { id?: unknown };
type Message = { text?: unknown; chat?: Chat };
interface Update {
  update_id?: unknown;
  message?: Message;
  callback_query?: { id?: unknown; data?: unknown; message?: Message };
}
const withRest = new Set(['find', 'otp', 'blocksub']);
const commands = new Set(['start', 'menu', 'help', 'new', 'batch', 'inbox', 'unread', 'otp', 'list', 'find',
  'pinned', 'note', 'share', 'trash', 'block', 'blocksub', 'allow', 'rules', 'stats', 'cleanup', 'domains', 'keys', 'export']);

function commandFrom(text: string): Target | null {
  const found = /^\/([a-z]+)(?:@[A-Za-z0-9_]+)?(?:\s+([\s\S]*))?$/i.exec(text.trim().slice(0, 1024));
  if (!found) return null;
  const verb = found[1].toLowerCase();
  const rest = found[2]?.trim() ?? '';
  if (!commands.has(verb)) return ['help'];
  if (withRest.has(verb)) return [verb, rest];
  if (verb === 'note') {
    const parts = /^(\S+)\s+([\s\S]*)$/.exec(rest);
    return parts ? [verb, parts[1], parts[2]] : [verb];
  }
  return [verb, ...rest.split(/\s+/, 3)];
}

export function telegramWebhook(actions: Hono<App>) {
  return new Hono<App>().post('/webhook/:userId', async c => {
    const ok = () => c.json({ ok: true });
    if (!rateLimit(c, 'telegram', clientIp(c), 360)) return c.json({ ok: true }, 429);
    const owner = c.req.param('userId');
    const presented = c.req.header('X-Telegram-Bot-Api-Secret-Token');
    if (!presented || !/^[A-Za-z0-9_-]{43}$/.test(presented) || !owner || owner.length > 128) return ok();
    const row = await c.env.DB.prepare(`SELECT n.*, ${ROLE_SQL} roles FROM user_notification n JOIN user u ON u.id = n.user_id
      WHERE n.user_id = ? AND n.telegram_webhook_active = 1`).bind(owner).first<NotificationRow & { roles: string | null }>();
    const secret = row?.telegram_webhook_secret;
    const [value, expected] = await Promise.all([sha256(presented), sha256(secret ?? 'inactive')]);
    const subtle = crypto.subtle as SubtleCrypto & { timingSafeEqual(a: Uint8Array, b: Uint8Array): boolean };
    if (!subtle.timingSafeEqual(value, expected) || !row?.telegram_bot_token || !secret) return ok();
    const roles = rolesFromSql(row.roles);
    if (!roles.some(role => role !== 'civilian')) return ok();
    const update: Update | null = await jsonObject(c.req.raw).catch(() => null);
    if (!update || !Number.isSafeInteger(update.update_id) || !Object.hasOwn(update, 'update_id')) return ok();
    const callback = update.callback_query;
    const message = callback ? callback.message : update.message;
    const chat = message?.chat?.id;
    if (typeof chat !== 'number' || !Number.isSafeInteger(chat) || String(chat) !== row.telegram_chat_id) return ok();
    const bot = row.telegram_bot_token;
    const ctx = c.executionCtx;
    const { env } = c;
    const origin = new URL(c.req.url).origin;
    if (typeof callback?.id === 'string' && callback.id.length <= 128) {
      ctx.waitUntil(telegram(bot, 'answerCallbackQuery', { callback_query_id: callback.id }));
    }
    ctx.waitUntil((async () => {
      const claimed = await env.DB.prepare(`INSERT OR IGNORE INTO telegram_update (user_id, secret_digest, update_id, expires_at)
        SELECT ?, ?, ?, ? WHERE EXISTS (SELECT 1 FROM user_notification WHERE user_id = ? AND telegram_webhook_active = 1 AND telegram_webhook_secret = ?)`)
        .bind(owner, b64(expected), update.update_id as number, Date.now() + 86_400_000, owner, secret).run();
      if (!claimed.meta.changes) return;
      let target: Target | null;
      let confirmed = false;
      if (callback) {
        target = typeof callback.data === 'string' ? await telegramAction(env, owner, callback.data) : null;
        if (target?.[0] === 'execute' && typeof callback.data === 'string') {
          const consumed = await telegramAction(env, owner, callback.data, true);
          target = consumed ? consumed.slice(1) as Target : null;
          confirmed = !!target;
        }
        if (!target) target = ['expired-action'];
      } else {
        target = typeof message?.text === 'string' ? commandFrom(message.text) : null;
      }
      if (target) {
        const current = await env.DB.prepare(`SELECT ${ROLE_SQL} roles FROM user u JOIN user_notification n ON n.user_id = u.id
          WHERE u.id = ? AND n.telegram_webhook_active = 1 AND n.telegram_webhook_secret = ?`)
          .bind(owner, secret).first<{ roles: string | null }>();
        if (!current) return;
        const freshRoles = rolesFromSql(current.roles);
        if (!freshRoles.some(role => role !== 'civilian')) return;
        const principal: Principal = { kind: 'session', roles: freshRoles, userId: owner, expiresAt: Date.now() + 60_000 };
        const session: TelegramSession = { env, principal, origin, bot, chat: String(chat), async call<T>(path: string, method = 'GET', body?: unknown) {
          const url = new URL(path, origin);
          const request = new Request(url, { method, headers: { Origin: origin, 'Content-Type': 'application/json' },
            body: body === undefined ? undefined : JSON.stringify(body) });
          bindings.set(request, principal);
          const response = await actions.fetch(request, env, ctx);
          if (!response.ok) {
            const data = await response.json<{ error?: string }>().catch(() => null);
            throw new HTTPException(response.status as 400, { message: data?.error ?? '操作失败。' });
          }
          return response.json<T>();
        } };
        await runBot(session, target, confirmed);
      }
    })().catch(() => console.error('Telegram update processing failed')));
    return ok();
  });
}

const bindings = new WeakMap<Request, App['Variables']['principal']>();
export function telegramPrincipal(request: Request) { return bindings.get(request); }
