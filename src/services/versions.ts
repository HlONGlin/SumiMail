import { sign } from '../crypto';
import type { Ctx, Env, OtpSummary } from '../types';

const validators = 30_000;

export function boxVersion(id: string) { return 'ver:box:' + id; }
export function userVersion(id: string) { return 'ver:user:' + id; }
export function boxOtp(id: string) { return 'otp:box:' + id; }

export async function publishVersion(env: Env, keys: string[]) {
  const version = crypto.randomUUID();
  await Promise.all(keys.map(async key => {
    const options = key.startsWith('ver:box:') ? { expirationTtl: 86_400 } : undefined;
    for (let attempt = 0; attempt < 3; attempt++) {
      try {
        await env.SITE_CONFIG.put(key, version, options);
        return;
      } catch {
        if (attempt === 2) {
          console.error('Inbox version write failed');
          return;
        }
        await new Promise(resolve => setTimeout(resolve, 1100 + Math.random() * 500));
      }
    }
  }));
}

export function publishOtp(env: Env, id: string, summary: OtpSummary) {
  return env.SITE_CONFIG.put(boxOtp(id), JSON.stringify(summary), { expirationTtl: 300 });
}

export async function conditional(c: Ctx, key: string) {
  const secret = c.env.SESSION_SECRET;
  const version = await c.env.SITE_CONFIG.get(key).catch(() => undefined);
  const { pathname, search } = new URL(c.req.url);
  const scope = JSON.stringify([c.get('principal').userId, pathname, search, key, version]);
  const incoming = c.req.header('If-None-Match');
  c.header('Cache-Control', 'private, no-cache');
  c.header('Vary', 'Cookie, X-API-Key');
  const startedAt = Date.now();
  async function tag(expiresAt: number) {
    return '"' + expiresAt + '.' + await sign(secret!, 'etag:' + expiresAt + ':' + scope) + '"';
  }
  if (secret && version !== undefined && incoming && incoming.length <= 4096) {
    for (const candidate of incoming.split(',').slice(0, 8)) {
      const value = candidate.trim().replace(/^W\//, '');
      const match = /^"(\d{13})\.[A-Za-z0-9_-]{43}"$/.exec(value);
      const expiresAt = Number(match?.[1]);
      if (expiresAt > startedAt && expiresAt <= startedAt + validators && value === await tag(expiresAt)) {
        c.header('ETag', value);
        return null;
      }
    }
  }
  // The signed deadline bounds stale KV reads and also covers time-based inbox expiry.
  return async (dataExpiry = Infinity) => {
    const expiresAt = Math.min(startedAt + validators, dataExpiry);
    if (secret && version !== undefined && expiresAt > Date.now()) c.header('ETag', await tag(expiresAt));
  };
}
