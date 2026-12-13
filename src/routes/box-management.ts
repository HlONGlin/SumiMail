import { Hono } from 'hono/tiny';
import { fail, jsonObject } from '../http';
import { EXPIRIES } from '../services/config';
import { createMailboxes, deleteMailboxes, ownedBox, PERMANENT } from '../services/mailboxes';
import { invalidateOtp } from '../services/otp-cache';
import { boxVersion, publishVersion, userVersion } from '../services/versions';
import type { App, SqlValue } from '../types';

export const boxManagement = new Hono<App>();
const EXTEND_LIMIT = 366 * 86_400_000;
const extendedExpiry = 'CASE WHEN expires_at >= ?1 OR ?2 = 0 THEN ?1 ELSE min(expires_at + ?2, ?1 - 1) END';

function mailboxIds(ids: unknown) {
  if (!Array.isArray(ids) || ids.length < 1 || ids.length > 50 ||
      ids.some(id => typeof id !== 'string' || !id || id.length > 128)) fail(400, 'Provide between 1 and 50 mailbox ids');
  return ids as string[];
}

function extension(value: unknown) {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0 || value > EXTEND_LIMIT) fail(400, 'Invalid extendMs');
  return value;
}

boxManagement.patch('/emails/:emailId', async c => {
  const id = c.req.param('emailId');
  const { expiryTime, expiresAt, extendMs, note, favorite, pinned, tags, groupName } = await jsonObject(c.req.raw);
  const now = Date.now();
  const updates: string[] = [];
  const values: SqlValue[] = [];
  function set(column: string, value: SqlValue) {
    updates.push(column + ' = ?');
    values.push(value);
  }
  if ([expiryTime, expiresAt, extendMs].filter(value => value !== undefined).length > 1) fail(400, 'Provide one expiry option');
  if (expiresAt !== undefined) {
    if (typeof expiresAt !== 'number' || !Number.isSafeInteger(expiresAt) || (expiresAt !== 0 && (expiresAt <= now || expiresAt > PERMANENT))) fail(400, 'Invalid expiresAt');
    set('expires_at', expiresAt || PERMANENT);
  }
  if (expiryTime !== undefined || extendMs !== undefined) {
    if (expiryTime !== undefined && (typeof expiryTime !== 'number' || !EXPIRIES.includes(expiryTime))) fail(400, 'Invalid expiryTime');
    updates.push('expires_at = ' + extendedExpiry);
    values.push(PERMANENT, extension(extendMs ?? expiryTime));
  }
  for (const [name, flag] of [['favorite', favorite], ['pinned', pinned]] as const) {
    if (flag === undefined) continue;
    if (typeof flag !== 'boolean') fail(400, 'Invalid ' + name);
    set(name, Number(flag));
  }
  if (tags !== undefined) {
    if (!Array.isArray(tags) || tags.length > 8 || tags.some(tag => typeof tag !== 'string' || !tag.trim() || tag.trim().length > 24)) fail(400, 'Invalid tags');
    set('tags_json', JSON.stringify([...new Set(tags.map(tag => tag.trim()))]));
  }
  if (groupName !== undefined) {
    if (typeof groupName !== 'string' || groupName.trim().length > 48) fail(400, 'Invalid groupName');
    set('group_name', groupName.trim());
  }
  if (note !== undefined) {
    if (note !== null && (typeof note !== 'string' || note.length > 300)) fail(400, 'Invalid mailbox note');
    set('note', typeof note === 'string' ? note.trim() || null : null);
  }
  if (!updates.length) fail(400, 'Provide a mailbox change');
  const owner = c.get('principal').userId;
  const row = await c.env.DB.prepare('UPDATE email SET ' + updates.join(', ') +
    ' WHERE id = ? AND userId = ? AND expires_at > ? RETURNING expires_at expiresAt, note, favorite, pinned, tags_json tagsJson, group_name groupName')
    .bind(...values, id, owner, now).first<{ expiresAt: number; note: string | null; favorite: number; pinned: number; tagsJson: string; groupName: string }>();
  if (!row) fail(404, 'Mailbox not found');
  await Promise.all([publishVersion(c.env, [boxVersion(id), userVersion(owner)]),
    ...(expiresAt !== undefined ? [invalidateOtp(c.env, id)] : [])]);
  const { tagsJson, favorite: starred, pinned: top, ...rest } = row;
  return c.json({ ...rest, favorite: !!starred, pinned: !!top, tags: JSON.parse(tagsJson), isPermanent: row.expiresAt >= PERMANENT });
});

boxManagement.post('/emails/batch-extend', async c => {
  const body = await jsonObject(c.req.raw);
  const ids = [...new Set(mailboxIds(body.ids))];
  const extendMs = extension(body.permanent === true ? 0 : body.extendMs);
  const owner = c.get('principal').userId;
  const input = JSON.stringify(ids);
  const now = Date.now();
  const { results } = await c.env.DB.prepare(`UPDATE email SET expires_at = ${extendedExpiry} WHERE userId = ?3 AND expires_at > ?4
    AND id IN (SELECT value FROM json_each(?5)) AND (
      SELECT count(*) FROM email WHERE userId = ?3 AND expires_at > ?4 AND id IN (SELECT value FROM json_each(?5))
    ) = ?6 RETURNING id, expires_at expiresAt`).bind(PERMANENT, extendMs, owner, now, input, ids.length)
    .all<{ id: string; expiresAt: number }>();
  if (!results.length) fail(404, 'One or more mailboxes are unavailable');
  await publishVersion(c.env, [userVersion(owner), ...ids.map(boxVersion)]);
  return c.json({ mailboxes: results });
});

boxManagement.post('/emails/batch-delete', async c => {
  const body = await jsonObject(c.req.raw);
  const ids = mailboxIds(body.ids);
  const { forcePermanent, forceProtected, only } = body;
  if ([forcePermanent, forceProtected].some(value => value !== undefined && typeof value !== 'boolean')) fail(400, 'Invalid protection flag');
  if (only !== undefined && only !== 'empty' && only !== 'due') fail(400, 'Invalid cleanup filter');
  return c.json(await deleteMailboxes(c, ids, forcePermanent === true || forceProtected === true, only));
});

boxManagement.post('/emails/:emailId/renew', async c => {
  const { removeOld, expiryTime, domain } = await jsonObject(c.req.raw);
  if (removeOld !== undefined && typeof removeOld !== 'boolean') fail(400, 'Invalid removeOld');
  const box = await ownedBox(c.env, c.get('principal').userId, c.req.param('emailId'), 404, true);
  const [mailbox] = await createMailboxes(c, [{ expiryTime, domain: domain ?? box.address.split('@').at(-1) }]);
  if (!removeOld) return c.json({ ...mailbox, removedOld: false });
  // Protect mailboxes that become permanent or favorited after the UI confirmation.
  const deleted = await deleteMailboxes(c, [box.id], false);
  return c.json({ ...mailbox, removedOld: deleted.deletedIds.length === 1 });
});
