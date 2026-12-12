import { getCookie, setCookie } from 'hono/cookie';
import { base64url, decodeBase64, encodeBase64, fromBase64url, legacyPasswordMatches, sha256Hex, sign, verify } from '../crypto';
import { fail, jsonObject, sameOrigin } from '../http';
import { clientIp, rateLimit } from '../security';
import type { Ctx, Env, Principal, Role } from '../types';
import { cacheGet, cachePut, CACHE_SECONDS } from './cache';
import { publicConfig, verifyTurnstile } from './config';

const COOKIE = '__Host-sumimail';
const SESSION_SECONDS = 8 * 60 * 60;
const cookieOptions = { path: '/', httpOnly: true, secure: true, sameSite: 'Lax' } as const;
const knownRoles: Role[] = ['emperor', 'duke', 'knight', 'civilian'];

export const ROLE_SQL = `(SELECT group_concat(r.name) FROM user_role ur JOIN role r ON r.id = ur.role_id
  WHERE ur.user_id = u.id)`;

function rolesFromSql(value: string | null): Role[] {
  const assigned = value?.split(',') ?? [];
  return knownRoles.filter(role => assigned.includes(role));
}

export function sessionSecret(env: Env): string {
  if (!env.SESSION_SECRET || env.SESSION_SECRET.length < 32) fail(503, 'Session signing is unavailable');
  return env.SESSION_SECRET;
}

export const apiCacheKey = (digest: string) => 'api-key/' + digest;

async function apiPrincipal(c: Ctx, value: string, digest: string): Promise<Principal> {
  const key = apiCacheKey(digest);
  const origin = new URL(c.req.url).origin;
  const cached = await cacheGet<Principal>(origin, key);
  if (cached && await c.env.SITE_CONFIG.get('revoked:key:' + digest) === null) return cached;

  const now = Date.now();
  const row = await c.env.DB.prepare(`SELECT u.id, k.expires_at, ${ROLE_SQL} AS roles
    FROM api_keys k JOIN user u ON u.id = k.user_id
    WHERE k.key IN (?, ?) AND k.enabled = 1 AND k.expires_at > ?`)
    .bind(value, 'sha256:' + digest, Math.floor(now / 1000)).first<{
      id: string; expires_at: number; roles: string | null;
    }>();
  if (!row) fail(401, 'Invalid API key');
  const principal: Principal = {
    kind: 'key', digest, userId: row.id, expiresAt: row.expires_at * 1000, roles: rolesFromSql(row.roles),
  };
  c.executionCtx.waitUntil(cachePut(origin, key, principal, Math.min(now + CACHE_SECONDS * 1000, principal.expiresAt)));
  return principal;
}

async function sessionPrincipal(c: Ctx): Promise<Principal> {
  const cookie = getCookie(c, COOKIE);
  if (!cookie || cookie.length > 2048) fail(401, 'Authentication required');
  const pieces = cookie.split('.');
  if (pieces.length !== 2 || !await verify(sessionSecret(c.env), 'session:' + pieces[0], pieces[1])) fail(401, 'Invalid session');
  try {
    const { userId, roles, expiresAt } = JSON.parse(decodeBase64(fromBase64url(pieces[0]))) as Omit<Principal, 'kind'>;
    if (typeof userId === 'string' && Array.isArray(roles) && Number.isSafeInteger(expiresAt) && expiresAt > Date.now()) {
      return { kind: 'session', userId, roles, expiresAt };
    }
  } catch {
    // An invalid payload is handled as an invalid session.
  }
  fail(401, 'Invalid or expired session');
}

export async function authenticate(c: Ctx, next: () => Promise<void>) {
  const key = c.req.header('X-API-Key');
  if (key !== undefined) {
    if (!/^[A-Za-z0-9_-]{8,128}$/.test(key)) fail(401, 'Invalid API key');
    const digest = await sha256Hex(key);
    if (!rateLimit(c, 'key', digest, 240)) return c.json({ error: 'Too many requests' }, 429);
    c.set('principal', await apiPrincipal(c, key, digest));
  } else {
    if (!['GET', 'HEAD'].includes(c.req.method) || c.req.header('Upgrade')) sameOrigin(c);
    c.set('principal', await sessionPrincipal(c));
  }
  await next();
}

export function requireAccess(c: Ctx, resource: 'email' | 'webhook' | 'keys' | 'admin') {
  const { kind, roles } = c.get('principal');
  if (kind === 'key' && resource === 'email') return;
  if (kind === 'session') {
    if (roles.includes('emperor')) return;
    if (resource !== 'admin' && roles.includes('duke')) return;
    if ((resource === 'email' || resource === 'webhook') && roles.includes('knight')) return;
  }
  fail(403, 'Permission denied');
}

export async function login(c: Ctx) {
  sameOrigin(c);
  if (!rateLimit(c, 'login', clientIp(c), 15)) return c.json({ error: 'Too many login attempts' }, 429);
  const { username, password, turnstileToken } = await jsonObject(c.req.raw);
  if (typeof username !== 'string' || !/^[A-Za-z0-9_-]{1,20}$/.test(username) ||
      typeof password !== 'string' || password.length < 8 || password.length > 4096) fail(400, 'Invalid credentials format');
  const secret = sessionSecret(c.env);
  if (c.env.AUTH_SECRET === undefined) fail(503, 'Legacy password verification is unavailable');
  await verifyTurnstile(c, turnstileToken);
  const row = await c.env.DB.prepare(`SELECT u.id, u.username, u.name, u.image, u.password, ${ROLE_SQL} AS roles
    FROM user u WHERE u.username = ?`).bind(username).first<{
      id: string; username: string; name: string | null; image: string | null; password: string | null; roles: string | null;
    }>();
  const matches = await legacyPasswordMatches(password, row?.password ?? 'A'.repeat(44), c.env.AUTH_SECRET);
  if (!row?.password || !matches) fail(401, 'Invalid username or password');
  let roles = rolesFromSql(row.roles);
  if (!roles.length) {
    const { defaultRole } = await publicConfig(c);
    // Match MoeMail's default assignment on first sign-in, without replacing any existing role.
    const roleId = crypto.randomUUID();
    const sql = c.env.DB;
    await sql.batch([
      sql.prepare('INSERT INTO role (id, name, created_at, updated_at) SELECT ?, ?, unixepoch(), unixepoch() WHERE NOT EXISTS (SELECT 1 FROM role WHERE name = ?)')
        .bind(roleId, defaultRole, defaultRole),
      sql.prepare('INSERT INTO user_role (user_id, role_id, created_at) SELECT ?, id, unixepoch() FROM role WHERE name = ? AND NOT EXISTS (SELECT 1 FROM user_role WHERE user_id = ?) ORDER BY id LIMIT 1')
        .bind(row.id, defaultRole, row.id),
    ]);
    const assigned = await sql.prepare(`SELECT ${ROLE_SQL} AS roles FROM user u WHERE u.id = ?`).bind(row.id).first<string>('roles');
    roles = rolesFromSql(assigned);
  }
  const expiresAt = Date.now() + SESSION_SECONDS * 1000;
  const data = base64url(encodeBase64(JSON.stringify({ userId: row.id, roles, expiresAt })));
  setCookie(c, COOKIE, data + '.' + await sign(secret, 'session:' + data), { ...cookieOptions, maxAge: SESSION_SECONDS });
  return c.json({ user: { id: row.id, username: row.username, name: row.name ?? row.username, image: row.image, roles: roles.map(name => ({ name })) }, expiresAt });
}

export function logout(c: Ctx) {
  sameOrigin(c);
  setCookie(c, COOKIE, '', { ...cookieOptions, maxAge: 0 });
  return c.json({ success: true });
}
