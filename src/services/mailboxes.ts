import { decodeBase64, encodeBase64, token } from '../crypto';
import { fail } from '../http';
import type { Ctx, EmailRow, Env, SqlValue } from '../types';
import { EXPIRIES, publicConfig } from './config';
import { invalidateOtp } from './otp-cache';
import { inboxHub } from './inbox-hub';
import { userVersion, boxVersion, publishVersion } from './versions';

export const PERMANENT = Date.UTC(9999, 0, 1);
// Namespaced mailbox shares use expires_at for the receiving window, not link expiry.
export const SLEEP_SHARE = "id GLOB 'sleep:*'";
export const EMAIL_COLUMNS = 'id, address, userId, created_at, expires_at';
export const LIVE = 'deleted_at IS NULL';
export const RECEIVED = "type IS NOT 'sent' AND " + LIVE;
export const FEED_COLUMNS = 'm.id, m.emailId, e.address email, m.from_address "from", m.subject, m.received_at receivedAt, m.otp_code otp, m.verify_link verifyLink, m.is_read isRead';
export const MESSAGE_HEAD = 'id, from_address, to_address, subject, sent_at, received_at';
export const MESSAGE_BODY = MESSAGE_HEAD + ', content, html';

export function serializeEmail(row: EmailRow, includeOwner: boolean) {
  return {
    id: row.id, address: row.address, ...(includeOwner ? { userId: row.userId } : {}),
    createdAt: new Date(row.created_at).toISOString(), expiresAt: new Date(row.expires_at).toISOString(),
  };
}

export async function ownedBox(env: Env, userId: string, id: string, status: 403 | 404 = 403, active = false) {
  const row = await env.DB.prepare('SELECT ' + EMAIL_COLUMNS + ' FROM email WHERE id = ? AND userId = ?' + (active ? ' AND expires_at > ?' : ''))
    .bind(id, userId, ...(active ? [Date.now()] : [])).first<EmailRow>();
  if (!row) fail(status, 'Email not found or permission denied');
  return row;
}

export function pageFilter(cursor: string | undefined, field: string, idField = 'id'): { sql: string; values: SqlValue[] } {
  if (!cursor) return { sql: '', values: [] };
  try {
    if (cursor.length > 512) throw new Error();
    const { timestamp, id } = JSON.parse(decodeBase64(cursor));
    if (!Number.isSafeInteger(timestamp) || typeof id !== 'string' || !id || id.length > 128) throw new Error();
    return { sql: ' AND (' + field + ', ' + idField + ') < (?, ?)', values: [timestamp, id] };
  } catch {
    fail(400, 'Invalid cursor');
  }
}

export function page<T extends { id: string }>(rows: T[], limit: number, timestamp: (row: T) => number) {
  const items = rows.slice(0, limit);
  const last = items.at(-1);
  const nextCursor = rows.length > limit && last ? encodeBase64(JSON.stringify({ timestamp: timestamp(last), id: last.id })) : null;
  return { items, nextCursor };
}

interface NewMailbox { id: string; address: string; expiresAt: number }

export async function createMailboxes(c: Ctx, inputs: unknown[]) {
  if (!inputs.length || inputs.length > 50) fail(400, 'Provide between 1 and 50 mailboxes');
  const { userId } = c.get('principal');
  const config = await publicConfig(c);
  const domains = config.emailDomains.split(',').map(item => item.trim().toLowerCase());
  const now = Date.now();
  const addresses = new Set<string>();
  const mailboxes: NewMailbox[] = [];
  for (const input of inputs) {
    if (!input || typeof input !== 'object' || Array.isArray(input)) fail(400, 'Invalid mailbox');
    const { name, expiryTime = config.defaultExpiry, domain } = input as Record<string, unknown>;
    if (typeof expiryTime !== 'number' || !EXPIRIES.includes(expiryTime)) fail(400, 'Invalid expiryTime');
    if (typeof domain !== 'string' || !domains.includes(domain.toLowerCase())) fail(400, 'Invalid domain');
    if (name !== undefined && (typeof name !== 'string' || (name !== '' &&
      !/^[A-Za-z0-9!#$%&'*+\-/=?^_`{|}~]+(?:\.[A-Za-z0-9!#$%&'*+\-/=?^_`{|}~]+)*$/.test(name)) || name.length > 64)) {
      fail(400, 'Invalid mailbox name');
    }
    const address = (name || token(6)) + '@' + domain.toLowerCase();
    if (addresses.has(address.toLowerCase())) fail(409, 'Mailbox address already exists');
    addresses.add(address.toLowerCase());
    mailboxes.push({ id: crypto.randomUUID(), address, expiresAt: expiryTime === 0 ? PERMANENT : now + expiryTime });
  }
  const configuredLimit = Number(config.maxEmails);
  const limit = Number.isSafeInteger(configuredLimit) && configuredLimit > 0 ? configuredLimit : 30;
  // One SQL statement guards all addresses and the quota in the same write transaction.
  const query = c.env.DB.prepare(`WITH items AS MATERIALIZED (
    SELECT json_extract(value, '$.id') id, json_extract(value, '$.address') address,
      json_extract(value, '$.expiresAt') expires_at FROM json_each(?1)
  ), allowed AS MATERIALIZED (
    SELECT NOT EXISTS (SELECT 1 FROM items i JOIN email e ON lower(e.address) = lower(i.address)) no_conflicts,
      (EXISTS (SELECT 1 FROM user_role ur JOIN role r ON r.id = ur.role_id WHERE ur.user_id = ?2 AND r.name = 'emperor')
        OR (SELECT count(*) FROM email WHERE userId = ?2 AND expires_at > ?3) + ?4 <= ?5) within_quota
  ) INSERT INTO email(id, address, userId, created_at, expires_at)
  SELECT id, address, ?2, ?3, expires_at FROM items, allowed WHERE no_conflicts AND within_quota
  RETURNING id`);
  const { results } = await query.bind(JSON.stringify(mailboxes), userId, now, mailboxes.length, limit).all();
  if (!results.length) {
    const conflict = await c.env.DB.prepare('SELECT 1 FROM email e JOIN json_each(?) i ON lower(e.address) = lower(i.value) LIMIT 1')
      .bind(JSON.stringify([...addresses])).first();
    if (conflict) fail(409, 'Mailbox address already exists');
    fail(403, 'Maximum active mailbox count exceeded (' + limit + ')');
  }
  await publishVersion(c.env, [userVersion(userId)]);
  return mailboxes.map(({ id, address }) => ({ id, email: address }));
}

export async function deleteMailboxes(c: Ctx, ids: string[], forceProtected: boolean, only?: 'empty' | 'due') {
  const { userId } = c.get('principal');
  const db = c.env.DB;
  const input = JSON.stringify(ids);
  const filter = only === 'empty' ? ' AND NOT EXISTS (SELECT 1 FROM message WHERE emailId = email.id)' :
    only === 'due' ? ' AND expires_at > ? AND expires_at < ?' : '';
  const now = Date.now();
  const [deleted, protectedRows] = await db.batch<{ id: string }>([
    db.prepare(`DELETE FROM email WHERE userId = ? AND id IN (SELECT value FROM json_each(?))
      AND (? = 1 OR (expires_at < ? AND favorite = 0))` + filter + ' RETURNING id')
      .bind(userId, input, Number(forceProtected), PERMANENT, ...(only === 'due' ? [now, now + 7_200_000] : [])),
    db.prepare('SELECT id FROM email WHERE userId = ? AND id IN (SELECT value FROM json_each(?)) AND (expires_at >= ? OR favorite = 1)')
      .bind(userId, input, PERMANENT),
  ]);
  const deletedIds = deleted.results.map(row => row.id);
  if (deletedIds.length) {
    const hub = inboxHub(c.env, userId);
    if (hub) c.executionCtx.waitUntil(hub.forget(deletedIds).catch(() => console.error('Inbox hub cleanup failed')));
    await Promise.all([
      publishVersion(c.env, [userVersion(userId), ...deletedIds.map(boxVersion)]),
      ...deletedIds.map(id => invalidateOtp(c.env, id)),
    ]);
  }
  return { deletedIds, protectedIds: protectedRows.results.map(row => row.id) };
}
