import { sign, sha256Hex } from './crypto';
import type { Ctx, Env } from './types';
import { CACHE_PATH } from './services/cache';
import { telegramAlerts } from './services/telegram-api';

const WINDOW = 60_000;
const MAX_BUCKETS = 20_000;
const limits = new Map<string, { window: number; current: number; previous: number }>();
const counters = { blocked: 0, spamBlocked: 0, paths: { vod: 0, php: 0, wordpress: 0, probes: 0, malformed: 0 }, rateLimited: { ip: 0, key: 0, login: 0, telegram: 0 } };
let prunedAt = -1;
let alertWindow = -1;
let alertEvents = 0;
let nextAlert = 0;

function securityAlert(env: Env, ctx: Pick<ExecutionContext, 'waitUntil'>) {
  const now = Date.now();
  const window = Math.floor(now / WINDOW);
  if (window !== alertWindow) { alertWindow = window; alertEvents = 0; }
  if (++alertEvents < 100 || now < nextAlert) return;
  nextAlert = now + 15 * WINDOW;
  ctx.waitUntil(telegramAlerts(env, '🛡 SumiMail 安全盾：单个边缘实例一分钟内拦截或限流达到 ' +
    alertEvents + ' 次。').catch(() => {}));
}

export function recordSpam(env: Env, ctx: ExecutionContext) {
  counters.spamBlocked++;
  securityAlert(env, ctx);
}

function record(env: Env, ctx: Pick<ExecutionContext, 'waitUntil'>, ip: string, category: string, status: number) {
  const dataset = env.SECURITY_LOG;
  if (!dataset) return;
  const prefix = ip.includes(':') ? ip.split(':').slice(0, 3).join(':') : ip.split('.').slice(0, 3).join('.');
  const scope = 'security:ip:' + prefix;
  const hash = env.SESSION_SECRET ? sign(env.SESSION_SECRET, scope) : sha256Hex(scope);
  ctx.waitUntil(hash.then(value => dataset.writeDataPoint({ indexes: [value.slice(0, 20)], blobs: [category], doubles: [status] })).catch(() => {}));
}

export function pathBlocked(request: Request, env: Env, ctx: ExecutionContext): boolean {
  let path: string;
  try {
    path = decodeURIComponent(new URL(request.url).pathname).toLowerCase();
  } catch {
    path = '';
  }
  const reason = !path || /[\u0000-\u001f]/.test(path) ? 'malformed'
    : /(?:^|\/)vod(?:\/|$)/.test(path) ? 'vod'
    : /\.php(?:[;/]|$)/.test(path) ? 'php'
    : /(?:^|\/)wp-[^/]+/.test(path) ? 'wordpress'
    : path.startsWith(CACHE_PATH) || /(?:^|\/)\.(?:git|env|svn)(?:[./]|$)/.test(path) ? 'probes'
    : null;
  if (reason) {
    counters.blocked++;
    counters.paths[reason]++;
    record(env, ctx, request.headers.get('CF-Connecting-IP') ?? 'local', reason, 404);
    securityAlert(env, ctx);
  }
  return reason !== null;
}

export function clientIp(c: Ctx): string {
  return c.req.header('CF-Connecting-IP') ?? 'local';
}

export function rateLimit(c: Ctx, kind: keyof typeof counters.rateLimited, identity: string, limit: number): boolean {
  const now = Date.now();
  const window = Math.floor(now / WINDOW);
  if (window !== prunedAt) {
    prunedAt = window;
    for (const [key, value] of limits) if (window - value.window > 1) limits.delete(key);
  }
  const key = kind + ':' + identity;
  let bucket = limits.get(key);
  if (!bucket && limits.size < MAX_BUCKETS) {
    bucket = { window, current: 0, previous: 0 };
    limits.set(key, bucket);
  }
  if (bucket && bucket.window !== window) {
    bucket.previous = window - bucket.window === 1 ? bucket.current : 0;
    bucket.current = 0;
    bucket.window = window;
  }
  const remaining = WINDOW - now % WINDOW;
  if (bucket && bucket.current + bucket.previous * remaining / WINDOW < limit) {
    bucket.current++;
    return true;
  }
  counters.rateLimited[kind]++;
  record(c.env, c.executionCtx, clientIp(c), 'rate-' + kind, 429);
  securityAlert(c.env, c.executionCtx);
  c.header('Retry-After', String(Math.ceil((remaining + WINDOW) / 1000)));
  return false;
}

export function securityStats() {
  return { ...counters, scope: 'isolate' };
}
