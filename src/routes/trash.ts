import { Hono } from 'hono/tiny';
import { batchIds, fail, jsonObject } from '../http';
import { ownedBox, page, pageFilter, RECEIVED } from '../services/mailboxes';
import { DAY, messagesChanged, TRASH_RETENTION } from '../services/trash';
import type { App } from '../types';

export const trash = new Hono<App>();
const owned = 'emailId IN (SELECT id FROM email WHERE userId = ?)';

trash.get('/trash', async c => {
  const now = Date.now();
  const filter = pageFilter(c.req.query('cursor'), 'm.deleted_at', 'm.id');
  const { results } = await c.env.DB.prepare(`SELECT m.id, m.emailId, e.address email, m.subject, m.from_address "from",
    m.deleted_at deletedAt FROM message m JOIN email e ON e.id = m.emailId
    WHERE e.userId = ? AND m.deleted_at > ?` + filter.sql + ' ORDER BY m.deleted_at DESC, m.id DESC LIMIT 51')
    .bind(c.get('principal').userId, now - TRASH_RETENTION, ...filter.values)
    .all<{ id: string; emailId: string; email: string; subject: string; from: string | null; deletedAt: number }>();
  const { items, nextCursor } = page(results, 50, row => row.deletedAt);
  return c.json({ messages: items.map(row => ({
    ...row, purgeAt: row.deletedAt + TRASH_RETENTION, remainingDays: Math.ceil((row.deletedAt + TRASH_RETENTION - now) / DAY),
  })), nextCursor });
});

trash.post('/feed/batch-trash', async c => {
  const owner = c.get('principal').userId;
  const ids = batchIds((await jsonObject(c.req.raw)).ids);
  const { results } = await c.env.DB.prepare(`UPDATE message SET deleted_at = ? WHERE ${RECEIVED} AND ${owned}
    AND id IN (SELECT value FROM json_each(?)) RETURNING emailId`)
    .bind(Date.now(), owner, JSON.stringify(ids)).all<{ emailId: string }>();
  if (results.length) await messagesChanged(c.env, owner, results.map(row => row.emailId));
  return c.json({ moved: results.length });
});

trash.post('/trash/:messageId/restore', async c => {
  const owner = c.get('principal').userId;
  const row = await c.env.DB.prepare('UPDATE message SET deleted_at = NULL WHERE id = ? AND deleted_at > ? AND ' +
    owned + ' RETURNING emailId').bind(c.req.param('messageId'), Date.now() - TRASH_RETENTION, owner).first<{ emailId: string }>();
  if (!row) fail(404, 'Message not found in trash');
  await messagesChanged(c.env, owner, row.emailId);
  return c.json({ success: true, emailId: row.emailId });
});

trash.delete('/trash/:messageId', async c => {
  const result = await c.env.DB.prepare('DELETE FROM message WHERE id = ? AND deleted_at IS NOT NULL AND ' + owned)
    .bind(c.req.param('messageId'), c.get('principal').userId).run();
  if (!result.meta.changes) fail(404, 'Message not found in trash');
  return c.json({ success: true });
});

trash.delete('/trash', async c => {
  const { meta } = await c.env.DB.prepare('DELETE FROM message WHERE deleted_at IS NOT NULL AND ' + owned)
    .bind(c.get('principal').userId).run();
  return c.json({ deleted: meta.changes });
});

trash.post('/emails/:emailId/clear', async c => {
  const id = c.req.param('emailId');
  const owner = c.get('principal').userId;
  await ownedBox(c.env, owner, id, 404, true);
  const { meta } = await c.env.DB.prepare('UPDATE message SET deleted_at = ? WHERE emailId = ? AND ' + owned + ' AND ' + RECEIVED)
    .bind(Date.now(), id, owner).run();
  if (meta.changes) await messagesChanged(c.env, owner, id);
  return c.json({ moved: meta.changes });
});
