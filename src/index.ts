import { Hono } from 'hono/tiny';
import { HTTPException } from 'hono/http-exception';
import { outbound } from './routes/outbound';
import { admin } from './routes/admin';
import { changePassword, register } from './routes/accounts';
import { fail } from './http';
import { notifications } from './routes/notifications';
import { keys } from './routes/keys';
import { privateShares, publicShares } from './routes/shares';
import { mail } from './routes/v1-mail';
import { v2 } from './routes/v2-mail';
import { webhooks } from './routes/webhooks';
import { telegramPrincipal, telegramWebhook } from './routes/telegram';
import { clientIp, pathBlocked, rateLimit } from './security';
import { authenticate, login, logout, requireAccess, session } from './services/auth';
import { publicConfig, saveConfig } from './services/config';
import { githubCallback, githubStart, GITHUB_CALLBACK } from './services/github';
import { cleanup, receive } from './services/receive';
import type { App, Env } from './types';

export { InboxHub } from './services/inbox-hub';

const app = new Hono<App>({ strict: false });
app.use('/api/*', async (c, next) => {
  c.header('Cache-Control', 'no-store');
  c.header('X-Content-Type-Options', 'nosniff');
  if (!rateLimit(c, 'ip', clientIp(c), 600)) return c.json({ error: 'Too many requests' }, 429);
  await next();
});
app.onError((error, c) => {
  if (error instanceof HTTPException) return c.json({ error: error.message }, error.status);
  console.error('SumiMail handler failed', error.name);
  return c.json({ error: 'Internal server error' }, 500);
});
app.notFound(c => c.json({ error: 'Not found' }, 404));

app.post('/api/auth/login', login);
app.post('/api/auth/register', register);
app.post('/api/auth/logout', logout);
app.get('/api/auth/session', session);
app.get('/api/auth/github', githubStart);
app.get(GITHUB_CALLBACK, githubCallback);
app.get('/api/config', authenticate, async c => c.json(await publicConfig(c)));
app.post('/api/config', authenticate, c => { requireAccess(c, 'admin'); return saveConfig(c); });

app.route('/api/shared', publicShares);
app.use('/api/emails/*', authenticate);
app.route('/api/emails', privateShares);
app.route('/api/emails', mail);
app.use('/api/v2/*', authenticate);
app.post('/api/v2/account/password', changePassword);
app.route('/api/v2/admin/outbound', outbound);
app.route('/api/v2/admin', admin);
app.route('/api/v2/notifications', notifications);
app.route('/api/v2', v2);
app.use('/api/webhook/*', authenticate);
app.route('/api/webhook', webhooks);
app.use('/api/api-keys/*', authenticate);
app.route('/api/api-keys', keys);
app.get('/api/me', authenticate, () => fail(403, 'Permission denied'));

// This router is reachable only after the Telegram webhook has verified its secret and chat.
const telegramActions = new Hono<App>({ strict: false });
telegramActions.use('*', async (c, next) => {
  const principal = telegramPrincipal(c.req.raw);
  if (!principal) fail(403, 'Permission denied');
  c.set('principal', principal);
  await next();
});
telegramActions.onError((error, c) => error instanceof HTTPException
  ? c.json({ error: error.message }, error.status)
  : c.json({ error: 'Operation failed' }, 500));
telegramActions.get('/api/config', async c => c.json(await publicConfig(c)));
telegramActions.route('/api/emails', privateShares);
telegramActions.route('/api/emails', mail);
telegramActions.route('/api/v2/admin', admin);
telegramActions.route('/api/v2', v2);
telegramActions.route('/api/api-keys', keys);
const telegramIngress = new Hono<App>().route('/api/v2/telegram', telegramWebhook(telegramActions));

function fetch(request: Request, env: Env, ctx: ExecutionContext) {
  if (pathBlocked(request, env, ctx)) return new Response(null, { status: 404 });
  const url = new URL(request.url);
  if (request.method === 'POST' && /^\/api\/v2\/telegram\/webhook\/[^/]+\/?$/.test(url.pathname)) return telegramIngress.fetch(request, env, ctx);
  if (/^\/api(?:\/|$)/.test(url.pathname)) return app.fetch(request, env, ctx);
  if (env.ASSETS && (request.method === 'GET' || request.method === 'HEAD') &&
      (url.pathname === '/' || /^\/shared\/(?:message\/)?[A-Za-z0-9_-]+\/?$/.test(url.pathname))) {
    return env.ASSETS.fetch(new Request(new URL('/index.html', url), request));
  }
  return env.ASSETS?.fetch(request) ?? new Response(null, { status: 404 });
}

async function scheduled(_controller: ScheduledController, env: Env, ctx: ExecutionContext) {
  await cleanup(env, ctx);
}

export default { fetch, email: receive, scheduled } satisfies ExportedHandler<Env>;
