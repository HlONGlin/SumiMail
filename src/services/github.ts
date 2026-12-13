import { getCookie, setCookie } from 'hono/cookie';
import { b64, base64url, sha256, sign, token, verify } from '../crypto';
import { fail } from '../http';
import { clientIp, rateLimit } from '../security';
import type { Ctx } from '../types';
import { defaultRoleStatements, githubEnabled, issueSession, rolesFromSql, ROLE_SQL, sessionSecret } from './auth';
import { githubSignupAllowed, publicConfig } from './config';

export const GITHUB_CALLBACK = '/api/auth/callback/github';
const STATE_SECONDS = 600;
const githubApi = 'https://api.github.com';
const profileColumns = 'u.id, u.username, u.name, u.email, u.image, u.auth_revision revision';
interface LinkedUser { id: string; roles: string | null; revision: string | null }
interface GitHubUser { id: number; login: string; name?: string | null; email?: string | null; avatar_url?: string | null }
interface GitHubEmail { email: string; primary: boolean; verified: boolean }

function flow(c: Ctx) {
  const { origin, protocol } = new URL(c.req.url);
  const secure = protocol === 'https:';
  const redirectUri = origin + GITHUB_CALLBACK;
  return {
    redirectUri,
    cookie: secure ? '__Secure-sumimail-github-state' : 'sumimail-github-state',
    options: { path: GITHUB_CALLBACK, secure, httpOnly: true, sameSite: 'Lax' } as const,
    signatureScope: 'github:state:' + redirectUri + ':' + c.env.AUTH_GITHUB_ID + ':',
  };
}

const pkceVerifier = (secret: string, state: string) => sign(secret, 'github:pkce:' + state);

export async function githubStart(c: Ctx) {
  if (!githubEnabled(c.env)) fail(404, 'GitHub login is unavailable');
  if (!rateLimit(c, 'login', clientIp(c), 15)) return c.json({ error: 'Too many login attempts' }, 429);
  const { redirectUri, cookie, options, signatureScope } = flow(c);
  const secret = sessionSecret(c.env);
  const payload = token(24) + '.' + (Date.now() + STATE_SECONDS * 1000);
  const state = payload + '.' + await sign(secret, signatureScope + payload);
  const challenge = base64url(b64(await sha256(await pkceVerifier(secret, state))));
  const url = new URL('https://github.com/login/oauth/authorize');
  url.search = new URLSearchParams({
    client_id: c.env.AUTH_GITHUB_ID!, redirect_uri: redirectUri, scope: 'read:user user:email', state,
    code_challenge: challenge, code_challenge_method: 'S256',
  }).toString();
  c.header('Referrer-Policy', 'no-referrer');
  setCookie(c, cookie, state, { ...options, maxAge: STATE_SECONDS });
  return c.redirect(url.href, 302);
}

async function githubJson<T>(url: string, options: RequestInit): Promise<T> {
  const response = await fetch(url, { ...options, redirect: 'error', signal: AbortSignal.timeout(5000) });
  if (!response.ok) {
    console.error('GitHub API error', new URL(url).pathname, response.status);
    throw new Error('GitHub request failed: ' + response.status);
  }
  return response.json<T>();
}

function linkedUser(db: D1Database, accountId: string) {
  return db.prepare('SELECT ' + profileColumns + ', ' + ROLE_SQL + ' AS roles FROM account a JOIN user u ON u.id = a.userId ' +
    "WHERE a.provider = 'github' AND a.providerAccountId = ?").bind(accountId).first<LinkedUser>();
}

async function verifiedEmail(user: GitHubUser, headers: HeadersInit) {
  const emails = await githubJson<GitHubEmail[]>(githubApi + '/user/emails?per_page=100', { headers });
  const verified = emails.filter(item => item?.verified === true && typeof item.email === 'string' && item.email.length > 0 && item.email.length <= 254);
  return (verified.find(item => item.email === user.email) ?? verified.find(item => item.primary === true))?.email ?? null;
}

async function linkEmail(db: D1Database, accountId: string, email: string) {
  // The existing provider association wins on retries. A verified email can only add the first GitHub link to a user.
  await db.prepare("INSERT INTO account (userId, type, provider, providerAccountId) SELECT u.id, 'oauth', 'github', ? " +
    "FROM user u WHERE u.email = ? AND NOT EXISTS (SELECT 1 FROM account WHERE userId = u.id AND provider = 'github') " +
    'ON CONFLICT(provider, providerAccountId) DO NOTHING').bind(accountId, email).run();
  return linkedUser(db, accountId);
}

async function createUser(c: Ctx, accountId: string, user: GitHubUser, email: string | null) {
  const db = c.env.DB;
  const id = crypto.randomUUID();
  const { defaultRole } = await publicConfig(c);
  const name = typeof user.name === 'string' && user.name.trim() ? user.name : user.login;
  const image = typeof user.avatar_url === 'string' ? user.avatar_url.slice(0, 2048) : null;
  // D1 batches are transactional. A repeated callback only observes the existing account.
  await db.batch([
    db.prepare('INSERT INTO user (id, name, email, image, emailVerified) SELECT ?, ?, ?, ?, ? ' +
      "WHERE NOT EXISTS (SELECT 1 FROM account WHERE provider = 'github' AND providerAccountId = ?) " +
      'ON CONFLICT(email) DO NOTHING').bind(id, name.slice(0, 256), email, image, email ? Date.now() : null, accountId),
    db.prepare("INSERT INTO account (userId, type, provider, providerAccountId) SELECT id, 'oauth', 'github', ? FROM user WHERE id = ?")
      .bind(accountId, id),
    ...defaultRoleStatements(db, id, defaultRole),
  ]);
  return linkedUser(db, accountId);
}

export async function githubCallback(c: Ctx) {
  const { redirectUri, cookie, options, signatureScope } = flow(c);
  const stored = getCookie(c, cookie);
  setCookie(c, cookie, '', { ...options, maxAge: 0 });
  c.header('Referrer-Policy', 'no-referrer');
  const state = c.req.query('state');
  const redirectError = (error: 'oauth_state' | 'oauth_failed' | 'signup_disabled') => c.redirect('/?auth_error=' + error, 302);
  if (!githubEnabled(c.env)) return redirectError('oauth_failed');
  if (!state || stored !== state) return redirectError('oauth_state');
  const match = /^([\w-]{32}\.([0-9]{13}))\.([\w-]{43})$/.exec(state);
  if (!match || Number(match[2]) <= Date.now()) return redirectError('oauth_state');
  try {
    const secret = sessionSecret(c.env);
    if (!await verify(secret, signatureScope + match[1], match[3])) return redirectError('oauth_state');
    const code = c.req.query('code');
    if (c.req.query('error') !== undefined || !code || code.length > 2048) return redirectError('oauth_failed');

    const result = await githubJson<{ access_token?: string; error?: string }>('https://github.com/login/oauth/access_token', {
      method: 'POST', headers: { Accept: 'application/json' },
      body: new URLSearchParams({ client_id: c.env.AUTH_GITHUB_ID!, client_secret: c.env.AUTH_GITHUB_SECRET!,
        code, redirect_uri: redirectUri, code_verifier: await pkceVerifier(secret, state),
      }),
    });
    if (result.error || typeof result.access_token !== 'string' || !result.access_token) {
      console.error('GitHub OAuth token error', result.error ?? 'missing_token');
      return redirectError('oauth_failed');
    }
    const headers = { Authorization: 'Bearer ' + result.access_token, 'User-Agent': 'SumiMail', Accept: 'application/vnd.github+json' };
    const user = await githubJson<GitHubUser>(githubApi + '/user', { headers });
    if (!Number.isSafeInteger(user.id) || user.id <= 0 || typeof user.login !== 'string' || !user.login) return redirectError('oauth_failed');

    const accountId = String(user.id);
    let account = await linkedUser(c.env.DB, accountId);
    if (!account) {
      const email = await verifiedEmail(user, headers);
      if (email) account = await linkEmail(c.env.DB, accountId, email);
      if (!account && !await githubSignupAllowed(c.env)) return redirectError('signup_disabled');
      if (!account) account = await createUser(c, accountId, user, email);
      // A same-email signup may have committed while this callback was reading.
      if (!account && email) account = await linkEmail(c.env.DB, accountId, email);
    }
    if (!account) return redirectError('oauth_failed');
    await issueSession(c, account.id, rolesFromSql(account.roles), account.revision);
    return c.redirect('/', 302);
  } catch (error) {
    console.error('GitHub OAuth callback failed', error instanceof Error ? `${error.name}: ${error.message}` : String(error));
    return redirectError('oauth_failed');
  }
}
