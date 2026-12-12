import { getCookie, setCookie } from 'hono/cookie';
import { base64url, decodeBase64, encodeBase64, fromBase64url, legacyPasswordMatches, sha256Hex, sign, verify } from '../crypto';
import { fail, jsonObject, sameOrigin } from '../http';
import { clientIp, rateLimit } from '../security';
import type { Ctx, Env, Principal, Role } from '../types';
import { inboxHub } from './inbox-hub';
import { cacheGet, cachePut, CACHE_SECONDS } from './cache';
import { boxVersion, conditional, userVersion } from './versions';
import { publicConfig, verifyTurnstile } from './config';

const SESSION_SECONDS = 8 * 60 * 60;
const cookieOptions = { path: '/', httpOnly: true, sameSite: 'Lax' } as const;
const knownRoles: Role[] = ['emperor', 'duke', 'knight', 'civilian'];

function sessionCookie(c: Ctx) {
  const { protocol, hostname } = new URL(c.req.url);
  const localHttp = protocol === 'http:' && (hostname === 'localhost' || hostname === '127.0.0.1');
  return { name: localHttp ? 'sumimail' : '__Host-sumimail', secure: !localHttp };
}

export const ROLE_SQL = `(SELECT group_concat(r.name) FROM user_role ur JOIN role r ON r.id = ur.role_id
  WHERE ur.user_id = u.id)`;

export function rolesFromSql(value: string | null): Role[] {
  const assigned = value?.split(',') ?? [];
  return knownRoles.filter(role => assigned.includes(role));
}

export function sessionSecret(env: Env): string {
  if (!env.SESSION_SECRET || env.SESSION_SECRET.length < 32) fail(503, 'Session signing is unavailable');
  return env.SESSION_SECRET;
}

export function githubEnabled(env: Env): boolean {
  return Boolean(env.AUTH_GITHUB_ID && env.AUTH_GITHUB_SECRET);
}

function profile(row: { id: string; username: string | null; name: string | null; email?: string | null }, roles: Role[]) {
  const username = row.username ?? row.name ?? row.email ?? 'user';
  return { id: row.id, username, name: row.name ?? username, roles: roles.map(name => ({ name })) };
}

export async function issueSession(c: Ctx, userId: string, roles: Role[], revision: string | null) {
  const expiresAt = Date.now() + SESSION_SECONDS * 1000;
  const data = base64url(encodeBase64(JSON.stringify({ userId, roles, expiresAt, revision })));
  const { name, secure } = sessionCookie(c);
  setCookie(c, name, data + '.' + await sign(sessionSecret(c.env), 'session:' + data), { ...cookieOptions, secure, maxAge: SESSION_SECONDS });
  return expiresAt;
}

export function defaultRoleStatements(db: D1Database, userId: string, role: Role, revision?: string) {
  const current = revision ? ' AND auth_revision = ?' : '';
  const revisionArgs = revision ? [revision] : [];
  return [
    db.prepare(
      'INSERT INTO role (id, name, created_at, updated_at) SELECT ?, ?, unixepoch(), unixepoch() ' +
      'WHERE NOT EXISTS (SELECT 1 FROM role WHERE name = ?) AND EXISTS (SELECT 1 FROM user WHERE id = ?' + current + ')',
    ).bind(crypto.randomUUID(), role, role, userId, ...revisionArgs),
    db.prepare(
      'INSERT INTO user_role (user_id, role_id, created_at) SELECT ?, id, unixepoch() FROM role ' +
      'WHERE name = ? AND EXISTS (SELECT 1 FROM user WHERE id = ?' + current + ')' +
      ' AND NOT EXISTS (SELECT 1 FROM user_role WHERE user_id = ?) ORDER BY id LIMIT 1',
    ).bind(userId, role, userId, ...revisionArgs, userId),
  ];
}

export const apiCacheKey = (digest: string) => 'api-key/' + digest;

async function apiPrincipal(c: Ctx, value: string, digest: string): Promise<Principal> {
  const key = apiCacheKey(digest);
  const origin = new URL(c.req.url).origin;
  const cached = await cacheGet<Principal>(origin, key);
  if (cached) {
    const [revoked, deleted] = await Promise.all([
      c.env.SITE_CONFIG.get('revoked:key:' + digest), c.env.SITE_CONFIG.get('deleted:user:' + cached.userId),
    ]);
    if (revoked === null && deleted === null) return cached;
  }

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
  const path = c.req.path;
  const box = /^\/api\/emails\/([A-Za-z0-9_-]+)(?:\/meta)?\/?$/.exec(path);
  const version = c.req.method !== 'GET' || !c.req.header('If-None-Match') || c.req.query('type') === 'sent' ? undefined
    : /^\/api\/v2\/(?:feed|mailboxes)\/?$/.test(path) ? userVersion
    : box && c.req.query('view') === 'feed' && !path.replace(/\/$/, '').endsWith('/meta') ? userVersion
    : box ? () => boxVersion(box[1]) : undefined;
  const principal = await readSession(c, version);
  if (!principal) fail(401, 'Authentication required');
  return principal;
}

const revisionKey = (id: string) => 'auth:user:' + id;

export async function invalidateSessions(c: Ctx, id: string, revision: string, deleted = false) {
  await c.env.SITE_CONFIG.put(revisionKey(id), revision, deleted ? { expirationTtl: SESSION_SECONDS + 120 } : undefined);
  await inboxHub(c.env, id)?.closeCredentials(deleted).catch(() => console.error('Session WebSocket eviction failed'));
}

async function readSession(c: Ctx, version?: (userId: string) => string): Promise<Principal | null> {
  const cookie = getCookie(c, sessionCookie(c).name);
  if (!cookie || cookie.length > 2048) return null;
  const pieces = cookie.split('.');
  if (pieces.length !== 2 || !await verify(sessionSecret(c.env), 'session:' + pieces[0], pieces[1])) return null;
  try {
    const { userId, roles, expiresAt, revision = null } = JSON.parse(decodeBase64(fromBase64url(pieces[0])));
    if (typeof userId === 'string' && Array.isArray(roles) && Number.isSafeInteger(expiresAt) && expiresAt > Date.now()) {
      const principal: Principal = { kind: 'session', userId, roles, expiresAt };
      if (version && roles.some(role => role === 'emperor' || role === 'duke' || role === 'knight') &&
          await c.env.SITE_CONFIG.get(revisionKey(userId)) === revision) {
        c.set('principal', principal);
        if (!await conditional(c, version(userId))) {
          c.set('validatedMailTag', true);
          return principal;
        }
      }
      const current = await c.env.DB.prepare(`SELECT auth_revision revision, ${ROLE_SQL} roles FROM user u WHERE u.id = ?`)
        .bind(userId).first<{ revision: string | null; roles: string | null }>();
      if (current && current.revision === revision) return { kind: 'session', userId, roles: rolesFromSql(current.roles), expiresAt };
    }
  } catch {
    // An invalid payload is handled as an invalid session.
  }
  return null;
}

export async function sessionStillValid(c: Ctx) {
  const current = await readSession(c);
  return current?.roles.some(role => role === 'emperor' || role === 'duke' || role === 'knight') ?? false;
}

export async function session(c: Ctx) {
  const [principal, config] = await Promise.all([readSession(c), publicConfig(c)]);
  if (principal) {
    const user = await c.env.DB.prepare(`SELECT id, username, name, email, password IS NOT NULL hasPassword, username IS NOT NULL hasUsername,
      EXISTS (SELECT 1 FROM account a WHERE a.userId = user.id AND a.provider = 'github') githubLinked FROM user WHERE id = ?`).bind(principal.userId)
      .first<{ id: string; username: string | null; name: string | null; email: string | null; hasPassword: number; hasUsername: number; githubLinked: number }>();
    if (user) return c.json({
      authenticated: true,
      user: profile(user, principal.roles),
      githubLinked: !!user.githubLinked, hasPassword: !!user.hasPassword, hasUsername: !!user.hasUsername,
      realtimeMode: c.env.REALTIME_MODE === 'do' && c.env.INBOX_HUB ? 'do' : 'etag',
      emailDomains: config.emailDomains,
      maxEmails: config.maxEmails, defaultExpiry: config.defaultExpiry, siteNotice: config.siteNotice,
      adminContact: config.adminContact, allowPasswordSignup: config.allowPasswordSignup,
      allowGithubSignup: config.allowGithubSignup,
    });
  }
  return c.json({ authenticated: false, turnstile: config.turnstile, oauth: { github: githubEnabled(c.env) }, allowPasswordSignup: config.allowPasswordSignup,
    siteNotice: config.siteNotice, adminContact: config.adminContact });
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
    if (c.get('validatedMailTag')) return c.body(null, 304);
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
  sessionSecret(c.env);
  if (c.env.AUTH_SECRET === undefined) fail(503, 'Legacy password verification is unavailable');
  await verifyTurnstile(c, turnstileToken);
  const row = await c.env.DB.prepare(`SELECT u.id, u.username, u.name, u.image, u.password, u.auth_revision revision, ${ROLE_SQL} AS roles
    FROM user u WHERE u.username = ?`).bind(username).first<{
      id: string; username: string; name: string | null; image: string | null; password: string | null; roles: string | null; revision: string | null;
    }>();
  const matches = await legacyPasswordMatches(password, row?.password ?? 'A'.repeat(44), c.env.AUTH_SECRET);
  if (!row?.password || !matches) fail(401, 'Invalid username or password');
  let roles = rolesFromSql(row.roles);
  if (!roles.length) {
    const { defaultRole } = await publicConfig(c);
    // Match MoeMail's default assignment on first sign-in, without replacing any existing role.
    const sql = c.env.DB;
    await sql.batch(defaultRoleStatements(sql, row.id, defaultRole));
    const assigned = await sql.prepare(`SELECT ${ROLE_SQL} AS roles FROM user u WHERE u.id = ?`).bind(row.id).first<string>('roles');
    roles = rolesFromSql(assigned);
  }
  const expiresAt = await issueSession(c, row.id, roles, row.revision);
  return c.json({ user: { ...profile(row, roles), image: row.image }, expiresAt });
}

export function logout(c: Ctx) {
  sameOrigin(c);
  const { name, secure } = sessionCookie(c);
  setCookie(c, name, '', { ...cookieOptions, secure, maxAge: 0 });
  return c.json({ success: true });
}
