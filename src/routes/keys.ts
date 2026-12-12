import { Hono } from 'hono/tiny';
import { sha256Hex, token } from '../crypto';
import { fail, jsonObject } from '../http';
import { apiCacheKey, requireAccess } from '../services/auth';
import { cacheDelete } from '../services/cache';
import { inboxHub } from '../services/inbox-hub';
import type { App, Ctx } from '../types';

const keys = new Hono<App>();
keys.use('*', async (c, next) => { requireAccess(c, 'keys'); await next(); });
const YEAR = 365 * 86_400;
const isoSeconds = (at: number | null) => at === null ? null : new Date(at * 1000).toISOString();

keys.get('/', async c => {
  const { results } = await c.env.DB.prepare('SELECT id, user_id userId, name, created_at createdAt, expires_at expiresAt, enabled FROM api_keys WHERE user_id = ? ORDER BY created_at DESC, id DESC')
    .bind(c.get('principal').userId).all<{ id: string; userId: string; name: string; createdAt: number | null; expiresAt: number | null; enabled: number }>();
  return c.json({ apiKeys: results.map(row => ({ ...row, createdAt: isoSeconds(row.createdAt), expiresAt: isoSeconds(row.expiresAt), enabled: !!row.enabled })) });
});

keys.post('/', async c => {
  const { name } = await jsonObject(c.req.raw);
  if (typeof name !== 'string' || !name.trim() || name.length > 128) fail(400, 'Invalid API key name');
  const key = 'mk_' + token(24);
  const now = Math.floor(Date.now() / 1000);
  const row = await c.env.DB.prepare(`INSERT INTO api_keys(id, user_id, name, key, created_at, expires_at, enabled)
    VALUES (?, ?, ?, ?, ?, ?, 1) ON CONFLICT(name, user_id) DO NOTHING RETURNING id`)
    .bind(crypto.randomUUID(), c.get('principal').userId, name, 'sha256:' + await sha256Hex(key), now, now + YEAR).first();
  if (!row) fail(409, 'API key name already exists');
  return c.json({ key });
});

async function changeKey(c: Ctx, action: 'delete' | 'toggle' | 'rotate' | 'revoke', enabled?: boolean) {
  const id = c.req.param('id');
  const db = c.env.DB;
  const owner = c.get('principal').userId;
  const stored = await db.prepare('SELECT key, enabled FROM api_keys WHERE id = ? AND user_id = ?')
    .bind(id, owner).first<{ key: string; enabled: number }>();
  if (!stored) fail(404, 'API key not found');
  const key = action === 'rotate' ? 'mk_' + token(24) : undefined;
  const digest = stored.key.startsWith('sha256:') ? stored.key.slice(7) : await sha256Hex(stored.key);
  // Publish before the mutation. A cache hit seeing the marker revalidates against D1.
  if (stored.enabled && (action !== 'toggle' || !enabled)) {
    await c.env.SITE_CONFIG.put('revoked:key:' + digest, '1', { expirationTtl: 120 });
  } else if (action === 'toggle' && enabled) {
    await c.env.SITE_CONFIG.delete('revoked:key:' + digest);
  }
  const conditions = ' WHERE id = ? AND user_id = ? AND key = ? AND enabled = ? RETURNING id';
  const params = [id, owner, stored.key, stored.enabled];
  const mutation = action === 'delete' ? db.prepare('DELETE FROM api_keys' + conditions).bind(...params)
    : key ? db.prepare('UPDATE api_keys SET key = ?, expires_at = ?, enabled = 1' + conditions)
      .bind('sha256:' + await sha256Hex(key), Math.floor(Date.now() / 1000) + YEAR, ...params)
    : db.prepare('UPDATE api_keys SET enabled = ?' + conditions).bind(Number(enabled === true), ...params);
  const result = await mutation.first();
  await cacheDelete(new URL(c.req.url).origin, apiCacheKey(digest));
  if (!result) fail(409, 'API key changed during the request');
  const hub = inboxHub(c.env, owner);
  if (hub && (action !== 'toggle' || !enabled)) {
    await hub.closeApiKey(digest).catch(() => console.error('API key WebSocket eviction failed'));
  }
  return c.json(key ? { key } : { success: true });
}

keys.delete('/:id', c => changeKey(c, 'delete'));
keys.post('/:id/rotate', c => changeKey(c, 'rotate'));
keys.post('/:id/revoke', c => changeKey(c, 'revoke'));
keys.patch('/:id', async c => {
  const { enabled } = await jsonObject(c.req.raw);
  if (typeof enabled !== 'boolean') fail(400, 'enabled must be a boolean');
  return changeKey(c, 'toggle', enabled);
});

export { keys };
