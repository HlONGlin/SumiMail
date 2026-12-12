import { cacheDelete, cacheGet, cachePut, CACHE_SECONDS } from './cache';
import { fail, jsonObject } from '../http';
import type { Ctx, Env, Role } from '../types';

export const EXPIRIES = [0, 3_600_000, 86_400_000, 604_800_000];
export const assignableRoles = ['civilian', 'knight', 'duke'] as const;
const configKey = 'site-config';
const domainPattern = /^(?=.{1,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/i;

interface PublicConfig {
  defaultRole: Exclude<Role, 'emperor'>;
  emailDomains: string;
  adminContact: string;
  siteNotice: string;
  defaultExpiry: number;
  allowGithubSignup: boolean;
  allowPasswordSignup: boolean;
  maxEmails: string;
  turnstile: { enabled: boolean; siteKey: string };
}

export async function githubSignupAllowed(env: Env) {
  return (await env.SITE_CONFIG.get('ALLOW_GITHUB_SIGNUP') ?? env.ALLOW_GITHUB_SIGNUP) === 'true';
}

export async function publicConfig(c: Ctx): Promise<PublicConfig> {
  const origin = new URL(c.req.url).origin;
  const cached = await cacheGet<PublicConfig>(origin, configKey);
  if (cached) return cached;
  const validUntil = Date.now() + CACHE_SECONDS * 1000;
  const [role, domains, contact, maxEmails, enabled, siteKey, expiry, github, password, notice] = await Promise.all([
    'DEFAULT_ROLE', 'EMAIL_DOMAINS', 'ADMIN_CONTACT', 'MAX_EMAILS', 'TURNSTILE_ENABLED', 'TURNSTILE_SITE_KEY',
    'DEFAULT_EXPIRY', 'ALLOW_GITHUB_SIGNUP', 'ALLOW_PASSWORD_SIGNUP', 'SITE_NOTICE',
  ].map(key => c.env.SITE_CONFIG.get(key)));
  const config: PublicConfig = {
    defaultRole: assignableRoles.find(item => item === role) ?? 'civilian',
    emailDomains: domains || 'moemail.app',
    adminContact: contact ?? '',
    siteNotice: notice ?? '',
    defaultExpiry: EXPIRIES.find(value => String(value) === expiry) ?? 86_400_000,
    allowGithubSignup: (github ?? c.env.ALLOW_GITHUB_SIGNUP) === 'true',
    allowPasswordSignup: password === 'true',
    maxEmails: maxEmails || '30',
    turnstile: { enabled: enabled === 'true', siteKey: siteKey ?? '' },
  };
  c.executionCtx.waitUntil(cachePut(origin, configKey, config, validUntil));
  return config;
}

export async function saveConfig(c: Ctx) {
  const { defaultRole, emailDomains, adminContact, maxEmails, turnstile, defaultExpiry,
    allowGithubSignup, allowPasswordSignup, siteNotice } = await jsonObject(c.req.raw);
  const role = assignableRoles.find(item => item === defaultRole);
  if (!role || typeof emailDomains !== 'string' || typeof adminContact !== 'string' ||
      typeof maxEmails !== 'string' || !/^\d+$/.test(maxEmails) || Number(maxEmails) > 100_000 ||
      Number(maxEmails) < 1 || adminContact.length > 1000) fail(400, 'Invalid site configuration');
  const domains = emailDomains.split(',').map(domain => domain.trim().toLowerCase());
  if (domains.some(domain => !domainPattern.test(domain))) fail(400, 'Invalid email domain');
  const values: [string, string][] = [
    ['DEFAULT_ROLE', role], ['EMAIL_DOMAINS', domains.join(',')],
    ['ADMIN_CONTACT', adminContact], ['MAX_EMAILS', maxEmails],
  ];
  if (defaultExpiry !== undefined) {
    if (typeof defaultExpiry !== 'number' || !EXPIRIES.includes(defaultExpiry)) fail(400, 'Invalid default expiry');
    values.push(['DEFAULT_EXPIRY', String(defaultExpiry)]);
  }
  for (const [key, flag] of [['ALLOW_GITHUB_SIGNUP', allowGithubSignup], ['ALLOW_PASSWORD_SIGNUP', allowPasswordSignup]] as const) {
    if (flag === undefined) continue;
    if (typeof flag !== 'boolean') fail(400, 'Invalid signup option');
    values.push([key, String(flag)]);
  }
  if (siteNotice !== undefined) {
    if (typeof siteNotice !== 'string' || siteNotice.length > 1000) fail(400, 'Invalid site notice');
    values.push(['SITE_NOTICE', siteNotice]);
  }
  let clearSecret = false;
  if (turnstile !== undefined) {
    if (!turnstile || typeof turnstile !== 'object' || Array.isArray(turnstile)) fail(400, 'Invalid Turnstile configuration');
    const { enabled, siteKey, secretKey, clearSecretKey } = turnstile as Record<string, unknown>;
    if (typeof enabled !== 'boolean' || typeof siteKey !== 'string' || siteKey.length > 512 ||
        (secretKey !== undefined && (typeof secretKey !== 'string' || secretKey.length > 512))) {
      fail(400, 'Invalid Turnstile configuration');
    }
    if (clearSecretKey !== undefined && typeof clearSecretKey !== 'boolean') fail(400, 'Invalid Turnstile configuration');
    clearSecret = clearSecretKey === true;
    if (enabled && (clearSecret || !siteKey || !(secretKey || await c.env.SITE_CONFIG.get('TURNSTILE_SECRET_KEY')))) {
      fail(400, 'Turnstile requires both a site key and a secret key');
    }
    if (!clearSecret && typeof secretKey === 'string' && secretKey) values.push(['TURNSTILE_SECRET_KEY', secretKey]);
    values.push(['TURNSTILE_SITE_KEY', siteKey], ['TURNSTILE_ENABLED', String(enabled)]);
  }
  try {
    await Promise.all([
      ...values.map(([key, value]) => c.env.SITE_CONFIG.put(key, value)),
      ...(clearSecret ? [c.env.SITE_CONFIG.delete('TURNSTILE_SECRET_KEY')] : []),
    ]);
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
