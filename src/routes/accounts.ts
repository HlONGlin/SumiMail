import { legacyPasswordHash, legacyPasswordMatches, token } from '../crypto';
import { fail, jsonObject, sameOrigin } from '../http';
import { clientIp, rateLimit } from '../security';
import { defaultRoleStatements, invalidateSessions, issueSession, sessionSecret } from '../services/auth';
import { publicConfig, verifyTurnstile } from '../services/config';
import type { Ctx, Role } from '../types';

const validUsername = (value: unknown): value is string => typeof value === 'string' && /^[A-Za-z0-9_-]{1,20}$/.test(value);
const validPassword = (value: unknown): value is string => typeof value === 'string' && value.length >= 8 && value.length <= 4096;

function passwordSalt(c: Ctx) {
  if (c.env.AUTH_SECRET === undefined) fail(503, 'Legacy password verification is unavailable');
  return c.env.AUTH_SECRET;
}

export function newPasswordHash(c: Ctx, value: unknown) {
  if (!validPassword(value)) fail(400, 'Password must be between 8 and 4096 characters');
  return legacyPasswordHash(value, passwordSalt(c));
}

export async function createPasswordUser(c: Ctx, input: Record<string, unknown>, role: Exclude<Role, 'emperor'>) {
  const { username, password, name, email } = input;
  if (!validUsername(username)) fail(400, 'Invalid username');
  if (name !== undefined && (typeof name !== 'string' || name.length > 128)) fail(400, 'Invalid name');
  if (email !== undefined && (typeof email !== 'string' || email.length > 254 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email))) fail(400, 'Invalid email');
  const hash = await newPasswordHash(c, password);
  const id = crypto.randomUUID();
  const db = c.env.DB;
  const [insert] = await db.batch([
    db.prepare('INSERT INTO user (id, username, password, name, email) SELECT ?, ?, ?, ?, ? WHERE NOT EXISTS ' +
      '(SELECT 1 FROM user WHERE username = ? COLLATE NOCASE OR email = ? COLLATE NOCASE) ON CONFLICT DO NOTHING RETURNING id')
      .bind(id, username, hash, typeof name === 'string' ? name.trim() || null : null, email ?? null, username, email ?? null),
    ...defaultRoleStatements(db, id, role),
  ]);
  if (!insert.results.length) fail(409, 'Username or email already exists');
  return id;
}

export async function register(c: Ctx) {
  sameOrigin(c);
  if (!rateLimit(c, 'login', clientIp(c), 15)) return c.json({ error: 'Too many registration attempts' }, 429);
  if (await c.env.SITE_CONFIG.get('ALLOW_PASSWORD_SIGNUP') !== 'true') fail(403, 'Registration is disabled');
  const input = await jsonObject(c.req.raw);
  await verifyTurnstile(c, input.turnstileToken);
  sessionSecret(c.env);
  const { defaultRole } = await publicConfig(c);
  // Public registration only accepts unverified credentials. Email linking is reserved for verified identities.
  const id = await createPasswordUser(c, { username: input.username, password: input.password }, defaultRole);
  await issueSession(c, id, [defaultRole], null);
  return c.json({ success: true }, 201);
}

export async function changePassword(c: Ctx) {
  const principal = c.get('principal');
  if (principal.kind !== 'session') fail(403, 'Permission denied');
  const { oldPassword, password, username } = await jsonObject(c.req.raw);
  const db = c.env.DB;
  const row = await db.prepare('SELECT username, password, auth_revision FROM user WHERE id = ?').bind(principal.userId)
    .first<{ username: string | null; password: string | null; auth_revision: string | null }>();
  if (!row) fail(401, 'Authentication required');
  if (row.password && (!validPassword(oldPassword) || !await legacyPasswordMatches(oldPassword, row.password, passwordSalt(c)))) {
    fail(403, 'Current password is incorrect');
  }
  if (!row.username && username !== undefined && !validUsername(username)) fail(400, 'Invalid username');
  const chosen = row.username ?? (typeof username === 'string' ? username : 'sumi_' + token(9));
  const revision = crypto.randomUUID();
  const result = await db.prepare('UPDATE user SET password = ?, username = ?, auth_revision = ? WHERE id = ? ' +
    'AND auth_revision IS ? AND password IS ? AND (username IS NOT NULL OR NOT EXISTS ' +
    '(SELECT 1 FROM user other WHERE other.id <> user.id AND other.username = ? COLLATE NOCASE)) RETURNING id')
    .bind(await newPasswordHash(c, password), chosen, revision, principal.userId, row.auth_revision, row.password, chosen).first();
  if (!result) fail(409, 'Username unavailable or account changed');
  await invalidateSessions(c, principal.userId, revision);
  await issueSession(c, principal.userId, principal.roles, revision);
  return c.json({ success: true, username: chosen });
}
