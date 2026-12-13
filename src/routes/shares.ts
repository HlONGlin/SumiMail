import { Hono } from 'hono/tiny';
import { token } from '../crypto';
import { fail, jsonObject } from '../http';
import { requireAccess } from '../services/auth';
import { LIVE, MESSAGE_BODY, ownedBox, RECEIVED, serializeEmail } from '../services/mailboxes';
import type { App, Ctx, EmailRow } from '../types';
import { isoMessage, messagePage, readerMessage, READER_COLUMNS, type MessageRow, type ReaderFields } from './v1-mail';

const privateShares = new Hono<App>();
const publicShares = new Hono<App>();
interface Share { id: string; target: string; token: string; created_at: number; expires_at: number | null }

function ownership(c: Ctx, emailId: string) {
  requireAccess(c, 'email');
  return ownedBox(c.env, c.get('principal').userId, emailId, 404);
}

function shareRoutes(base: string, table: 'email_share' | 'message_share', column: 'email_id' | 'message_id') {
  const message = column === 'message_id';
  const columns = 'id, token, created_at, expires_at, ' + column + ' AS target';
  const idField = message ? 'messageId' : 'emailId';
  async function prepare(c: Ctx, includeTrash = false) {
    const emailId = c.req.param('emailId')!;
    await ownership(c, emailId);
    const id = c.req.param(idField)!;
    if (message && !await c.env.DB.prepare('SELECT 1 FROM message WHERE id = ? AND emailId = ?' + (includeTrash ? '' : ' AND ' + LIVE)).bind(id, emailId).first()) {
      fail(404, 'Message not found');
    }
    return id;
  }
  function serialize(row: Share) {
    return {
      id: row.id, [idField]: row.target, token: row.token,
      createdAt: new Date(row.created_at).toISOString(), expiresAt: row.expires_at === null ? null : new Date(row.expires_at).toISOString(),
    };
  }
  privateShares.get(base, async c => {
    const id = await prepare(c);
    const { results } = await c.env.DB.prepare('SELECT ' + columns + ' FROM ' + table + ' WHERE ' + column + ' = ? ORDER BY created_at DESC, id DESC')
      .bind(id).all<Share>();
    return c.json({ shares: results.map(serialize), total: results.length });
  });
  privateShares.post(base, async c => {
    const { expiresIn = 0 } = await jsonObject(c.req.raw);
    const now = Date.now();
    if (typeof expiresIn !== 'number' || !Number.isSafeInteger(expiresIn) || expiresIn < 0 || expiresIn > 8.64e15 - now) {
      fail(400, 'Invalid expiresIn');
    }
    const id = await prepare(c);
    const row = await c.env.DB.prepare('INSERT INTO ' + table + ' (id, ' + column + ', token, created_at, expires_at) VALUES (?, ?, ?, ?, ?) RETURNING ' + columns)
      .bind(crypto.randomUUID(), id, 's_' + token(12), now, expiresIn ? now + expiresIn : null).first<Share>();
    return c.json(serialize(row!), 201);
  });
  const remove = async (c: Ctx) => {
    const shareId = c.req.param('shareId') ?? c.req.query('shareId');
    if (!shareId || shareId.length > 128) fail(400, 'shareId is required');
    const id = await prepare(c, true);
    await c.env.DB.prepare('DELETE FROM ' + table + ' WHERE ' + column + ' = ? AND id = ?').bind(id, shareId).run();
    return c.json({ success: true });
  };
  privateShares.delete(base, remove);
  privateShares.delete(base + '/:shareId', remove);
}

shareRoutes('/:emailId/share', 'email_share', 'email_id');
shareRoutes('/:emailId/messages/:messageId/share', 'message_share', 'message_id');

async function sharedEmail(c: Ctx, shareToken: string) {
  const row = await c.env.DB.prepare('SELECT e.*, s.expires_at AS share_expiry FROM email_share s JOIN email e ON e.id = s.email_id WHERE s.token = ?')
    .bind(shareToken).first<EmailRow & { share_expiry: number | null }>();
  if (!row) fail(404, 'Share link not found or expired');
  if (row.share_expiry !== null && row.share_expiry <= Date.now()) fail(410, 'Share link has expired');
  if (row.expires_at <= Date.now()) fail(410, 'Email has expired');
  return row;
}

publicShares.get('/message/:token', async c => {
  const share = await c.env.DB.prepare('SELECT message_id, expires_at FROM message_share WHERE token = ?')
    .bind(c.req.param('token')).first<{ message_id: string; expires_at: number | null }>();
  if (!share) fail(404, 'Share link not found or expired');
  if (share.expires_at !== null && share.expires_at <= Date.now()) fail(410, 'Share link has expired');
  const details = c.req.query('view') === 'reader';
  const message = await c.env.DB.prepare('SELECT ' + MESSAGE_BODY + (details ? READER_COLUMNS : '') + ' FROM message WHERE id = ? AND ' + LIVE)
    .bind(share.message_id).first<MessageRow & ReaderFields>();
  if (!message) fail(404, 'Message not found');
  return c.json({ message: details ? isoMessage(readerMessage(message)) : isoMessage(message) });
});

publicShares.get('/:token', async c => c.json({ email: serializeEmail(await sharedEmail(c, c.req.param('token')), false) }));
publicShares.get('/:token/messages', async c => {
  const box = await sharedEmail(c, c.req.param('token'));
  return c.json(await messagePage(c.env, box.id, c.req.query('cursor'), false, true));
});
publicShares.get('/:token/messages/:messageId', async c => {
  const box = await sharedEmail(c, c.req.param('token'));
  const details = c.req.query('view') === 'reader';
  const message = await c.env.DB.prepare('SELECT ' + MESSAGE_BODY + (details ? READER_COLUMNS : '') + ' FROM message WHERE emailId = ? AND id = ? AND ' + RECEIVED)
    .bind(box.id, c.req.param('messageId')).first<MessageRow & ReaderFields>();
  if (!message) fail(404, 'Message not found');
  return c.json({ message: details ? isoMessage(readerMessage(message)) : isoMessage(message) });
});

export { privateShares, publicShares };
