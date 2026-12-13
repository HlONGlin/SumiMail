import { Hono } from 'hono/tiny';
import { boundedInteger, fail, jsonObject } from '../http';
import { permission } from './outbound';
import { messagesChanged } from '../services/trash';
import { extractOtp } from '../services/otp';
import { requireAccess } from '../services/auth';
import { boxVersion, conditional, userVersion } from '../services/versions';
import { createMailboxes, deleteMailboxes, EMAIL_COLUMNS, FEED_COLUMNS, LIVE, MESSAGE_BODY, ownedBox, page, pageFilter, RECEIVED, serializeEmail } from '../services/mailboxes';
import type { App, Ctx, EmailRow, Env } from '../types';

export interface MessageRow {
  id: string;
  from_address: string | null;
  to_address: string | null;
  subject: string;
  content: string;
  html: string | null;
  sent_at: number;
  received_at: number;
  type: string | null;
}

export const READER_COLUMNS = ', attachments_json, otp_code, verify_link';
export interface ReaderFields {
  attachments_json?: string | null;
  otp_code?: string | null;
  verify_link?: string | null;
}

export function readerMessage<T extends MessageRow & ReaderFields>(row: T, downloads = false) {
  const { attachments_json, otp_code, verify_link, ...message } = row;
  const extracted = extractOtp({ from: row.from_address, subject: row.subject, text: row.content, html: row.html ?? undefined });
  const verifyLink = verify_link ?? extracted.verifyLink;
  const verifyLinks = verifyLink ? [...new Set([verifyLink, ...extracted.verifyLinks])].slice(0, 3) : [];
  const attachments = attachments_json ? JSON.parse(attachments_json) as { filename: string; mimeType: string; size: number; downloadable?: boolean }[] : [];
  return { ...message, attachments: attachments.map(({ filename, mimeType, size, downloadable }) =>
    ({ filename, mimeType, size, ...(downloads && downloadable ? { downloadable } : {}) })),
    otp: otp_code ?? extracted.otp, verifyLink, verifyLinks };
}

export async function messagePage(env: Env, emailId: string, cursor: string | undefined, sent: boolean, summary = false) {
  const time = sent ? 'sent_at' : 'received_at';
  const where = ' WHERE emailId = ? AND ' + (sent ? "type = 'sent' AND " + LIVE : RECEIVED);
  const filter = pageFilter(cursor, time);
  const columns = summary ? 'id, from_address, to_address, subject, sent_at, received_at' : MESSAGE_BODY;
  const db = env.DB;
  const [count, list] = await db.batch<{ total: number } | MessageRow>([
    db.prepare('SELECT count(*) total FROM message' + where).bind(emailId),
    db.prepare('SELECT ' + columns + ' FROM message' + where + filter.sql + ' ORDER BY ' + time + ' DESC, id DESC LIMIT 21')
      .bind(emailId, ...filter.values),
  ]);
  const { items, nextCursor } = page(list.results as unknown as MessageRow[], 20, row => row[time]);
  return { messages: summary ? items.map(isoMessage) : items, nextCursor, total: (count.results[0] as { total: number }).total };
}

export function isoMessage<T extends { sent_at: number; received_at: number }>(row: T) {
  return { ...row, sent_at: new Date(row.sent_at).toISOString(), received_at: new Date(row.received_at).toISOString() };
}

const mail = new Hono<App>();
mail.use('*', async (c, next) => { requireAccess(c, 'email'); await next(); });

mail.get('/', async c => {
  const limit = boundedInteger(c.req.query('limit'), 20, 1, 300);
  const filter = pageFilter(c.req.query('cursor'), 'created_at');
  const where = ' FROM email WHERE userId = ? AND expires_at > ?';
  const params = [c.get('principal').userId, Date.now()] as const;
  const db = c.env.DB;
  const [count, list] = await db.batch<{ total: number } | EmailRow>([
    db.prepare('SELECT count(*) total' + where).bind(...params),
    db.prepare('SELECT ' + EMAIL_COLUMNS + where + filter.sql + ' ORDER BY created_at DESC, id DESC LIMIT ?')
      .bind(...params, ...filter.values, limit + 1),
  ]);
  const { items, nextCursor } = page(list.results as unknown as EmailRow[], limit, row => row.created_at);
  return c.json({ emails: items.map(row => serializeEmail(row, true)), nextCursor, total: (count.results[0] as { total: number }).total });
});

mail.post('/generate', async c => {
  const body = await jsonObject(c.req.raw);
  const [result] = await createMailboxes(c, [body]);
  return c.json(result);
});

async function checkSentHistory(c: Ctx) {
  if (c.req.query('type') !== 'sent') return false;
  const principal = c.get('principal');
  if (principal.kind === 'session' && principal.roles.includes('emperor')) return true;
  const role = principal.roles[0];
  const [enabled, raw] = await Promise.all(['EMAIL_SERVICE_ENABLED', 'EMAIL_ROLE_LIMITS'].map(key => c.env.SITE_CONFIG.get(key)));
  let limits: Record<string, unknown> | null = null;
  try { limits = raw && JSON.parse(raw); } catch { fail(403, 'Sent history is unavailable'); }
  if (enabled !== 'true' || !role || role === 'civilian' || (role !== 'emperor' && limits?.[role] === -1)) {
    fail(403, 'Sent history is unavailable');
  }
  return true;
}

mail.get('/send-permission', permission);

mail.get('/:id/meta', async c => {
  const id = c.req.param('id');
  const validator = await conditional(c, boxVersion(id));
  if (!validator) return c.body(null, 304);
  const box = await ownedBox(c.env, c.get('principal').userId, id);
  const sent = c.req.query('type') === 'sent';
  const result = await c.env.DB.prepare('SELECT count(*) total, max(' + (sent ? 'sent_at' : 'received_at') +
    ') latestAt FROM message WHERE emailId = ? AND ' + (sent ? "type = 'sent' AND " + LIVE : RECEIVED)).bind(id)
    .first<{ total: number; latestAt: number | null }>();
  await validator(box.expires_at);
  return c.json(result);
});

mail.get('/:id', async c => {
  const id = c.req.param('id');
  const sent = await checkSentHistory(c);
  const summary = !sent && c.req.query('view') === 'feed';
  const owner = c.get('principal').userId;
  const validator = await conditional(c, summary ? userVersion(owner) : boxVersion(id));
  if (!validator) return c.body(null, 304);
  const box = await ownedBox(c.env, c.get('principal').userId, id);
  const result = summary ? await mailboxFeed(c, id) : await messagePage(c.env, id, c.req.query('cursor'), sent);
  await validator(box.expires_at);
  return c.json(result);
});

async function mailboxFeed(c: Ctx, id: string) {
  const filter = pageFilter(c.req.query('cursor'), 'm.received_at', 'm.id');
  const from = ' FROM message m JOIN email e ON e.id = m.emailId WHERE e.id = ? AND ' + RECEIVED;
  const db = c.env.DB;
  const [count, list] = await db.batch([
    db.prepare('SELECT count(*) total' + from).bind(id),
    db.prepare('SELECT ' + FEED_COLUMNS + from + filter.sql + ' ORDER BY m.received_at DESC, m.id DESC LIMIT 51').bind(id, ...filter.values),
  ]);
  const { items, nextCursor } = page(list.results as { id: string; receivedAt: number; isRead: number }[], 50, row => row.receivedAt);
  return { messages: items.map(row => ({ ...row, isRead: !!row.isRead })), nextCursor, total: (count.results[0] as { total: number }).total };
}

mail.delete('/:id', async c => {
  const { deletedIds } = await deleteMailboxes(c, [c.req.param('id')], true);
  if (!deletedIds.length) fail(403, 'Email not found or permission denied');
  return c.json({ success: true });
});

mail.get('/:id/:messageId', async c => {
  const { id, messageId } = c.req.param();
  await ownedBox(c.env, c.get('principal').userId, id);
  const details = c.req.query('view') === 'reader';
  const message = await c.env.DB.prepare('SELECT ' + MESSAGE_BODY + ', type' + (details ? READER_COLUMNS : '') + ' FROM message WHERE emailId = ? AND id = ? AND ' + LIVE)
    .bind(id, messageId).first<MessageRow & ReaderFields>();
  if (!message) fail(404, 'Message not found');
  if (details) return c.json({ message: readerMessage(message, !!c.env.MAIL_ASSETS) });
  return c.json({ message: { ...message, sent_at: message.received_at } });
});

mail.delete('/:id/:messageId', async c => {
  const { id, messageId } = c.req.param();
  const userId = c.get('principal').userId;
  await ownedBox(c.env, userId, id);
  const permanent = c.req.query('permanent') === '1';
  const mutation = permanent ? 'DELETE FROM message' : 'UPDATE message SET deleted_at = ?';
  const result = await c.env.DB.prepare(mutation + ' WHERE emailId = ? AND id = ? AND EXISTS (SELECT 1 FROM email WHERE id = ? AND userId = ?)' +
    (permanent ? '' : ' AND ' + LIVE)).bind(...(permanent ? [] : [Date.now()]), id, messageId, id, userId).run();
  if (!result.meta.changes) fail(404, 'Message not found');
  await messagesChanged(c.env, userId, id);
  return c.json({ success: true });
});

export { mail };
