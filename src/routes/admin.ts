import { Hono } from 'hono/tiny';
import { token } from '../crypto';
import { boundedInteger, fail, jsonObject } from '../http';
import { securityStats } from '../security';
import { defaultRoleStatements, invalidateSessions, requireAccess, rolesFromSql, ROLE_SQL } from '../services/auth';
import { assignableRoles } from '../services/config';
import { PERMANENT, RECEIVED } from '../services/mailboxes';
import { cleanup } from '../services/receive';
import type { App } from '../types';
import { createPasswordUser, newPasswordHash } from './accounts';

const admin = new Hono<App>();
admin.use('*', async (c, next) => { requireAccess(c, 'admin'); await next(); });

const github = "EXISTS (SELECT 1 FROM account WHERE userId = u.id AND provider = 'github')";
const editable = "NOT EXISTS (SELECT 1 FROM user_role ur JOIN role r ON r.id = ur.role_id WHERE ur.user_id = ? AND r.name = 'emperor')";

function readRole(input: unknown) {
  const role = assignableRoles.find(value => value === input);
  if (!role) fail(400, 'Invalid role');
  return role;
}

admin.get('/users', async c => {
  const search = c.req.query('search')?.trim() ?? '';
  if (search.length > 254) fail(400, 'Search is too long');
  const offset = boundedInteger(c.req.query('offset'), 0, 0, 1_000_000);
  const limit = boundedInteger(c.req.query('limit'), 30, 1, 100);
  const { results } = await c.env.DB.prepare(`SELECT u.id, u.username, u.name, u.email, ${ROLE_SQL} roles, ${github} githubLinked,
    (SELECT count(*) FROM email WHERE userId = u.id AND expires_at > ?) activeMailboxes,
    (SELECT count(*) FROM message JOIN email ON email.id = message.emailId WHERE email.userId = u.id AND ${RECEIVED}) receivedMessages
    FROM user u WHERE ? = '' OR instr(lower(coalesce(u.username, '')), lower(?)) OR instr(lower(coalesce(u.name, '')), lower(?))
    OR instr(lower(coalesce(u.email, '')), lower(?)) ORDER BY coalesce(u.username, u.name, u.email, '') COLLATE NOCASE, u.id LIMIT ? OFFSET ?`)
    .bind(Date.now(), search, search, search, search, limit + 1, offset)
    .all<{ id: string; username: string | null; name: string | null; email: string | null; roles: string | null; githubLinked: number; activeMailboxes: number; receivedMessages: number }>();
  return c.json({ users: results.slice(0, limit).map(row => ({ ...row, roles: rolesFromSql(row.roles), githubLinked: !!row.githubLinked })),
    nextOffset: results.length > limit ? offset + limit : null });
});

admin.post('/users', async c => {
  const input = await jsonObject(c.req.raw);
  return c.json({ id: await createPasswordUser(c, input, readRole(input.role)) }, 201);
});

admin.patch('/users/:id/role', async c => {
  const id = c.req.param('id');
  const role = readRole((await jsonObject(c.req.raw)).role);
  const revision = crypto.randomUUID();
  const db = c.env.DB;
  const [changed] = await db.batch([
    db.prepare('UPDATE user SET auth_revision = ? WHERE id = ? AND ' + editable + ' RETURNING id').bind(revision, id, id),
    db.prepare('DELETE FROM user_role WHERE user_id = ? AND EXISTS (SELECT 1 FROM user WHERE id = ? AND auth_revision = ?)').bind(id, id, revision),
    ...defaultRoleStatements(db, id, role, revision),
  ]);
  if (!changed.results.length) fail(403, 'User unavailable or protected');
  await invalidateSessions(c, id, revision);
  return c.json({ success: true });
});

admin.patch('/users/:id/password', async c => {
  const id = c.req.param('id');
  const hash = await newPasswordHash(c, (await jsonObject(c.req.raw)).password);
  const revision = crypto.randomUUID();
  const user = await c.env.DB.prepare('UPDATE user SET password = ?, username = coalesce(username, ?), auth_revision = ? WHERE id = ? AND ' + editable + ' RETURNING username')
    .bind(hash, 'sumi_' + token(9), revision, id, id).first<{ username: string }>();
  if (!user) fail(403, 'User unavailable or protected');
  await invalidateSessions(c, id, revision);
  return c.json({ success: true, username: user.username });
});

admin.delete('/users/:id', async c => {
  const id = c.req.param('id');
  if (id === c.get('principal').userId) fail(403, 'Cannot delete your own account');
  const db = c.env.DB;
  if (!await db.prepare('SELECT id FROM user WHERE id = ? AND ' + editable).bind(id, id).first()) fail(403, 'User unavailable or protected');
  await c.env.SITE_CONFIG.put('deleted:user:' + id, '1', { expirationTtl: 120 });
  const [, changed] = await db.batch([
    db.prepare('DELETE FROM api_keys WHERE user_id = ? AND ' + editable).bind(id, id),
    db.prepare('DELETE FROM user WHERE id = ? AND ' + editable + ' RETURNING id').bind(id, id),
  ]);
  if (!changed.results.length) fail(403, 'User unavailable or protected');
  await invalidateSessions(c, id, crypto.randomUUID(), true);
  return c.json({ success: true });
});

admin.post('/cleanup', async c => {
  const result = await cleanup(c.env, c.executionCtx, Date.now(), true);
  return c.json(c.req.query('details') === '1' ? result : { deleted: result.expiredMailboxes });
});

admin.get('/overview', async c => {
  const totals = await c.env.DB.prepare(`SELECT (SELECT count(*) FROM user) users,
    (SELECT count(*) FROM email WHERE expires_at > ?) activeMailboxes,
    (SELECT count(*) FROM email WHERE expires_at >= ?) permanentMailboxes,
    (SELECT count(*) FROM message WHERE ${RECEIVED}) receivedMessages`).bind(Date.now(), PERMANENT).first();
  return c.json({ ...totals, realtimeMode: c.env.REALTIME_MODE === 'do' && c.env.INBOX_HUB ? 'do' : 'etag', ...securityStats() });
});

export { admin };
