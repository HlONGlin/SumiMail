import { cacheDelete, cacheGet, cachePut, CACHE_SECONDS } from './cache';
import { fail, jsonObject } from '../http';
import type { Ctx, Role } from '../types';

const roles = ['civilian', 'knight', 'duke'] as const;
const configKey = 'site-config';
const domainPattern = /^(?=.{1,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/i;

interface PublicConfig {
  defaultRole: Exclude<Role, 'emperor'>;
  emailDomains: string;
  adminContact: string;
  maxEmails: string;
  turnstile: { enabled: boolean; siteKey: string };
}

export async function publicConfig(c: Ctx): Promise<PublicConfig> {
  const origin = new URL(c.req.url).origin;
  const cached = await cacheGet<PublicConfig>(origin, configKey);
  if (cached) return cached;
  const validUntil = Date.now() + CACHE_SECONDS * 1000;
  const [role, domains, contact, maxEmails, enabled, siteKey] = await Promise.all([
    'DEFAULT_ROLE', 'EMAIL_DOMAINS', 'ADMIN_CONTACT', 'MAX_EMAILS', 'TURNSTILE_ENABLED', 'TURNSTILE_SITE_KEY',
  ].map(key => c.env.SITE_CONFIG.get(key)));
  const config: PublicConfig = {
    defaultRole: roles.find(item => item === role) ?? 'civilian',
    emailDomains: domains || 'moemail.app',
    adminContact: contact ?? '',
    maxEmails: maxEmails || '30',
    turnstile: { enabled: enabled === 'true', siteKey: siteKey ?? '' },
  };
  c.executionCtx.waitUntil(cachePut(origin, configKey, config, validUntil));
  return config;
}

export async function saveConfig(c: Ctx) {
  const { defaultRole, emailDomains, adminContact, maxEmails, turnstile } = await jsonObject(c.req.raw);
  const role = roles.find(item => item === defaultRole);
  if (!role || typeof emailDomains !== 'string' || typeof adminContact !== 'string' ||
      typeof maxEmails !== 'string' || !/^\d+$/.test(maxEmails) || Number(maxEmails) > 100_000 ||
      Number(maxEmails) < 1 || adminContact.length > 1000) fail(400, 'Invalid site configuration');
  const domains = emailDomains.split(',').map(domain => domain.trim().toLowerCase());
  if (domains.some(domain => !domainPattern.test(domain))) fail(400, 'Invalid email domain');
  const values: [string, string][] = [
    ['DEFAULT_ROLE', role], ['EMAIL_DOMAINS', domains.join(',')],
    ['ADMIN_CONTACT', adminContact], ['MAX_EMAILS', maxEmails],
  ];
  if (turnstile !== undefined) {
    if (!turnstile || typeof turnstile !== 'object' || Array.isArray(turnstile)) fail(400, 'Invalid Turnstile configuration');
    const { enabled, siteKey, secretKey } = turnstile as Record<string, unknown>;
    if (typeof enabled !== 'boolean' || typeof siteKey !== 'string' || siteKey.length > 512 ||
        (secretKey !== undefined && (typeof secretKey !== 'string' || secretKey.length > 512))) {
      fail(400, 'Invalid Turnstile configuration');
    }
    if (enabled && (!siteKey || !(secretKey || await c.env.SITE_CONFIG.get('TURNSTILE_SECRET_KEY')))) {
      fail(400, 'Turnstile requires both a site key and a secret key');
    }
    if (typeof secretKey === 'string' && secretKey) values.push(['TURNSTILE_SECRET_KEY', secretKey]);
    values.push(['TURNSTILE_SITE_KEY', siteKey], ['TURNSTILE_ENABLED', String(enabled)]);
  }
  try {
    await Promise.all(values.map(([key, value]) => c.env.SITE_CONFIG.put(key, value)));
  } finally {
    await cacheDelete(new URL(c.req.url).origin, configKey);
  }
  return c.json({ success: true });
}

export async function verifyTurnstile(c: Ctx, response: unknown) {
  // Read the switch directly so cached public configuration cannot bypass it.
  if (await c.env.SITE_CONFIG.get('TURNSTILE_ENABLED') !== 'true') return;
  if (typeof response !== 'string' || !response || response.length > 2048) fail(400, 'Turnstile token required');
  const secret = await c.env.SITE_CONFIG.get('TURNSTILE_SECRET_KEY');
  if (!secret) fail(503, 'Turnstile is unavailable');
  const verification = await fetch('https://challenges.cloudflare.com/turnstile/v0/siteverify', {
    method: 'POST', body: new URLSearchParams({ secret, response }), signal: AbortSignal.timeout(5000),
  }).catch(() => null);
  if (!verification?.ok) fail(503, 'Turnstile is unavailable');
  const result = await verification.json<{ success: boolean; hostname?: string }>().catch(() => null);
  if (!result) fail(503, 'Turnstile is unavailable');
  if (!result.success || result.hostname !== new URL(c.req.url).hostname) fail(403, 'Turnstile verification failed');
}
