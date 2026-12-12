import { sha256Hex } from '../crypto';
import { cachedOtp } from '../services/otp-cache';
import { Hono } from 'hono/tiny';
import { boundedInteger, fail, jsonObject } from '../http';
import { requireAccess } from '../services/auth';
import { boxVersion, conditional, publishVersion, userVersion } from '../services/versions';
import { createMailboxes, deleteMailboxes, FEED_COLUMNS, ownedBox, page, pageFilter, PERMANENT, RECEIVED } from '../services/mailboxes';
import { inboxHub } from '../services/inbox-hub';
import { EXPIRIES } from '../services/config';
import { extractOtp } from '../services/otp';
import { securityStats } from '../security';
import type { App, Env, OtpSummary } from '../types';

const v2 = new Hono<App>();
v2.use('*', async (c, next) => { requireAccess(c, 'email'); await next(); });

interface FeedRow {
  id: string; emailId: string; email: string; from: string | null; subject: string;
  receivedAt: number; otp: string | null; verifyLink: string | null; isRead: number;
}

v2.get('/mailboxes', async c => {
  const userId = c.get('principal').userId;
  const validator = await conditional(c, userVersion(userId));
  if (!validator) return c.body(null, 304);
  const { results } = await c.env.DB.prepare(
    `SELECT e.id, e.address, e.created_at createdAt, e.expires_at expiresAt, e.note,
      (SELECT count(*) FROM message WHERE emailId = e.id AND ${RECEIVED} AND is_read = 0) unreadCount,
      (SELECT otp_code FROM message WHERE emailId = e.id AND ${RECEIVED} AND otp_code IS NOT NULL
        ORDER BY received_at DESC, id DESC LIMIT 1) latestOtp
      FROM email e WHERE e.userId = ? AND e.expires_at > ?
      ORDER BY e.created_at DESC, e.id DESC LIMIT 500`,
  ).bind(userId, Date.now()).all<{
    id: string; address: string; createdAt: number; expiresAt: number; unreadCount: number; latestOtp: string | null; note: string | null;
  }>();
  await validator(Math.min(...results.map(row => row.expiresAt)));
  return c.json({ mailboxes: results.map(row => ({ ...row, isPermanent: row.expiresAt >= PERMANENT })) });
});

v2.get('/feed', c => feed(c));
v2.get('/search', c => feed(c, c.req.query('q')?.trim() ?? ''));

async function feed(c: import('../types').Ctx, term?: string) {
  const userId = c.get('principal').userId;
  const validator = term === undefined ? await conditional(c, userVersion(userId)) : undefined;
  if (validator === null) return c.body(null, 304);
  const now = Date.now();
  const query = ['e.userId = ?', 'e.expires_at > ?', RECEIVED];
  const values: (string | number)[] = [userId, now];
  const domain = c.req.query('domain')?.trim().toLowerCase();
  const emailId = c.req.query('emailId');
  const unread = c.req.query('unread');
  if (domain) {
    if (!/^[a-z0-9.-]{1,253}$/.test(domain)) fail(400, 'Invalid domain');
    query.push('e.address LIKE ?'); values.push('%@' + domain);
  }
  if (term !== undefined) {
    if (!term || term.length > 120) fail(400, 'Provide a search term of 1 to 120 characters');
    query.push("(instr(lower(e.address), ?) OR instr(lower(m.from_address), ?) OR instr(lower(m.subject), ?) OR instr(lower(m.otp_code), ?) OR instr(lower(m.content), ?))");
    values.push(...Array<string>(5).fill(term.toLowerCase()));
  }
  if (emailId) { query.push('e.id = ?'); values.push(emailId); }
  if (unread !== undefined && !['0', '1', 'false', 'true'].includes(unread)) fail(400, 'Invalid unread parameter');
  if (unread === '1' || unread === 'true') query.push('m.is_read = 0');
  const filter = pageFilter(c.req.query('cursor'), 'm.received_at', 'm.id');
  const from = ' FROM message m JOIN email e ON e.id = m.emailId WHERE ' + query.join(' AND ');
  const limit = boundedInteger(c.req.query('limit'), 50, 1, 100);
  const [stats, list] = await c.env.DB.batch<FeedRow | { total: number; expiresAt: number | null }>([
    c.env.DB.prepare('SELECT count(*) total, min(e.expires_at) expiresAt' + from).bind(...values),
    c.env.DB.prepare('SELECT ' + FEED_COLUMNS +
      from + filter.sql + ' ORDER BY m.received_at DESC, m.id DESC LIMIT ?').bind(...values, ...filter.values, limit + 1),
  ]);
  const { items, nextCursor } = page(list.results as unknown as FeedRow[], limit, row => row.receivedAt);
  const { total, expiresAt } = stats.results[0] as { total: number; expiresAt: number | null };
  await validator?.(expiresAt ?? undefined);
  return c.json({ messages: items.map(row => ({ ...row, isRead: !!row.isRead })), nextCursor, total });
}

v2.post('/feed/mark-all-read', async c => {
  const userId = c.get('principal').userId;
  const { meta } = await c.env.DB.prepare('UPDATE message SET is_read = 1 WHERE is_read = 0 AND ' + RECEIVED +
    ' AND emailId IN (SELECT id FROM email WHERE userId = ? AND expires_at > ?)')
    .bind(userId, Date.now()).run();
  if (meta.changes) await publishVersion(c.env, [userVersion(userId)]);
  return c.json({ changed: meta.changes });
});

v2.patch('/emails/:emailId', async c => {
  const id = c.req.param('emailId');
  const { expiryTime, note } = await jsonObject(c.req.raw);
  if (expiryTime === undefined && note === undefined) fail(400, 'Provide an expiry or note');
  if (expiryTime !== undefined && (typeof expiryTime !== 'number' || !EXPIRIES.includes(expiryTime))) fail(400, 'Invalid expiryTime');
  if (note != null && (typeof note !== 'string' || note.length > 300)) fail(400, 'Invalid mailbox note');
  const now = Date.now();
  const userId = c.get('principal').userId;
  const expiry = typeof expiryTime === 'number' ? expiryTime : null;
  const row = await c.env.DB.prepare('UPDATE email SET expires_at = CASE WHEN ?1 IS NULL OR expires_at >= ?2 THEN expires_at ' +
    'WHEN ?1 = 0 THEN ?2 ELSE min(expires_at + ?1, ?2 - 1) END, ' +
    'note = CASE WHEN ? THEN ? ELSE note END WHERE id = ? AND userId = ? AND expires_at > ? RETURNING expires_at expiresAt, note')
    .bind(expiry, PERMANENT, Number(note !== undefined), typeof note === 'string' ? note.trim() || null : null, id, userId, now)
    .first<{ expiresAt: number; note: string | null }>();
  if (!row) fail(404, 'Mailbox not found');
  await publishVersion(c.env, [boxVersion(id), userVersion(userId)]);
  return c.json({ ...row, isPermanent: row.expiresAt >= PERMANENT });
});

const EMPTY_OTP: OtpSummary = { otp: null, verifyLink: null, from: null, receivedAt: null };

async function latestOtp(env: Env, id: string, after = 0): Promise<OtpSummary> {
  const stored = await env.DB.prepare('SELECT otp_code otp, verify_link verifyLink, from_address "from", received_at receivedAt FROM message WHERE emailId = ? AND ' + RECEIVED +
    ' AND (otp_code IS NOT NULL OR verify_link IS NOT NULL) AND received_at > ? ORDER BY received_at DESC, id DESC LIMIT 1')
    .bind(id, after).first<OtpSummary>();
  if (stored) return stored;
  const { results } = await env.DB.prepare('SELECT from_address "from", received_at receivedAt, subject, content, html FROM message WHERE emailId = ? AND ' + RECEIVED +
    ' AND received_at > ? ORDER BY received_at DESC, id DESC LIMIT 10').bind(id, after)
    .all<{ from: string | null; receivedAt: number; subject: string; content: string; html: string | null }>();
  for (const row of results) {
    const match = extractOtp({ from: row.from, subject: row.subject, text: row.content, html: row.html ?? undefined });
    if (match.otp || match.verifyLink) return { ...match, from: row.from, receivedAt: row.receivedAt };
  }
  return EMPTY_OTP;
}

v2.get('/otp/:emailId', async c => {
  const id = c.req.param('emailId');
  const owner = c.get('principal').userId;
  const after = boundedInteger(c.req.query('after'), 0, 0, Number.MAX_SAFE_INTEGER);
  let result = await cachedOtp(c.env, id, owner, after);
  if (!result) {
    await ownedBox(c.env, owner, id, 403, true);
    result = await latestOtp(c.env, id, after);
  }
  const body = JSON.stringify(result);
  const tag = '"' + await sha256Hex(body) + '"';
  c.header('ETag', tag);
  c.header('Cache-Control', 'private, no-cache');
  c.header('Vary', 'Cookie, X-API-Key');
  const incoming = c.req.header('If-None-Match');
  if (incoming && incoming.length <= 4096 && incoming.split(',').some(value => value.trim().replace(/^W\//, '') === tag)) return c.body(null, 304);
  return c.body(body, 200, { 'Content-Type': 'application/json' });
});

v2.post('/emails/batch', async c => {
  const body = await jsonObject(c.req.raw);
  const entries = body.emails;
  if (!Array.isArray(entries)) fail(400, 'emails must be an array');
  return c.json({ emails: await createMailboxes(c, entries) });
});

v2.post('/emails/batch-delete', async c => {
  const body = await jsonObject(c.req.raw);
  if (!Array.isArray(body.ids) || body.ids.length < 1 || body.ids.length > 50 ||
      body.ids.some(id => typeof id !== 'string' || !id || id.length > 128)) fail(400, 'Provide between 1 and 50 mailbox ids');
  if (body.forcePermanent !== undefined && typeof body.forcePermanent !== 'boolean') fail(400, 'forcePermanent must be a boolean');
  return c.json(await deleteMailboxes(c, body.ids as string[], body.forcePermanent === true));
});

v2.patch('/emails/:emailId/messages/:messageId/read', async c => {
  const { emailId, messageId } = c.req.param();
  const { isRead } = await jsonObject(c.req.raw);
  if (typeof isRead !== 'boolean') fail(400, 'isRead must be a boolean');
  const userId = c.get('principal').userId;
  const result = await c.env.DB.prepare('UPDATE message SET is_read = ? WHERE emailId = ? AND id = ? AND ' + RECEIVED +
    ' AND EXISTS (SELECT 1 FROM email WHERE id = ? AND userId = ? AND expires_at > ?)')
    .bind(Number(isRead), emailId, messageId, emailId, userId, Date.now()).run();
  if (!result.meta.changes) fail(404, 'Message not found');
  await publishVersion(c.env, [userVersion(userId)]);
  return c.json({ success: true });
});

v2.get('/emails/:emailId/wait', async c => {
  const principal = c.get('principal');
  const after = boundedInteger(c.req.query('after'), 0, 0, Number.MAX_SAFE_INTEGER);
  const requested = boundedInteger(c.req.query('timeout'), 25, 0, 25) * 1000;
  const id = c.req.param('emailId');
  const hit = await cachedOtp(c.env, id, principal.userId, after);
  if (hit) return c.json(hit);
  const box = await ownedBox(c.env, principal.userId, id, 403, true);
  const checkedAt = Date.now();
  let result = await latestOtp(c.env, box.id, after);
  const timeout = Math.min(requested, box.expires_at - Date.now(), principal.expiresAt - Date.now());
  if (result.receivedAt === null && timeout > 0) {
    const hub = inboxHub(c.env, principal.userId);
    const start = Date.now();
    const hubAvailable = hub && await hub.wait(box.id, Math.max(after, checkedAt - 1), timeout).then(() => true, () => false);
    const pause = Math.min(timeout, 750) - (Date.now() - start);
    if (pause > 0 && !hubAvailable) await new Promise(resolve => setTimeout(resolve, pause));
    if (box.expires_at > Date.now() && principal.expiresAt > Date.now()) result = await latestOtp(c.env, box.id, after);
  }
  return c.json(result);
});

v2.get('/ws', async c => {
  if (c.req.header('Upgrade')?.toLowerCase() !== 'websocket') fail(400, 'WebSocket upgrade required');
  const principal = c.get('principal');
  const expiresAt = Math.min(principal.expiresAt, Date.now() + 15 * 60_000);
  const stub = inboxHub(c.env, principal.userId);
  if (!stub) fail(503, 'Realtime mode is unavailable');
  const headers = new Headers({ Upgrade: 'websocket', 'X-SumiMail-Expires': String(expiresAt) });
  if (principal.kind === 'key') headers.set('X-SumiMail-Key-Digest', principal.digest);
  return stub.fetch(new Request(new URL(c.req.url), { headers }));
});

v2.get('/security/stats', c => {
  requireAccess(c, 'admin');
  return c.json(securityStats());
});

export { v2 };
