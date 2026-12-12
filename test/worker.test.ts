/// <reference types="@cloudflare/vitest-plugin/types" />
import { applyD1Migrations, createExecutionContext, evictDurableObject, waitOnExecutionContext, type D1Migration } from 'cloudflare:test';
import { env } from 'cloudflare:workers';
import { createHash } from 'node:crypto';
import { beforeAll, describe, expect, it, vi } from 'vitest';
import worker from '../src/index';
import { legacyPasswordMatches } from '../src/crypto';
import { PERMANENT } from '../src/services/mailboxes';
import type { Env } from '../src/types';

declare global {
  namespace Cloudflare {
    interface Env extends TestBindings {}
  }
}
interface TestBindings extends Env { TEST_MIGRATIONS: D1Migration[] }

const domain = 'mail.example.org';
const oldKey = 'mk_fixture_legacy_key';
const password = 'legacy-密码-fixture';
const box = 'legacy-inbox';
const receivedAt = Date.UTC(2026, 11, 1);
const origin = 'https://sumimail.example.org';
const hash = createHash('sha256').update(password + 'fixture-moe-salt', 'utf8').digest('base64');
let emperorCookie: string;
let dukeCookie: string;

let ip = 0;
const nextIp = () => '2001:db8::' + (++ip).toString(16);

function request(path: string, options?: RequestInit, key: string | null = oldKey, overrides?: Env) {
  const headers = new Headers(options?.headers);
  if (!headers.has('CF-Connecting-IP')) headers.set('CF-Connecting-IP', nextIp());
  if (key) headers.set('X-API-Key', key);
  const ctx = createExecutionContext();
  const response = Promise.resolve(worker.fetch(new Request(origin + path, { ...options, headers }), overrides ?? env, ctx));
  return response.then(async res => {
    await waitOnExecutionContext(ctx);
    return res;
  });
}

function json(method: string, data: unknown, cookie?: string): RequestInit {
  return { method, headers: { 'Content-Type': 'application/json', ...(cookie ? { Cookie: cookie } : {}) }, body: JSON.stringify(data) };
}

async function login(username: string) {
  const response = await request('/api/auth/login', json('POST', { username, password }), null);
  expect(response.status).toBe(200);
  const cookie = response.headers.get('Set-Cookie')!;
  expect(cookie).toMatch(/__Host-sumimail=.*HttpOnly.*Secure.*SameSite=Lax/);
  return cookie.split(';', 1)[0];
}

beforeAll(async () => {
  const db = env.DB;
  await applyD1Migrations(db, env.TEST_MIGRATIONS.slice(0, 1));
  await db.batch([
    db.prepare("INSERT INTO user (id, username, password) VALUES ('u1', 'holi', ?), ('u2', 'ri', ?)").bind(hash, hash),
    db.prepare("INSERT INTO role (id, name) VALUES ('r1', 'emperor'), ('r2', 'duke')"),
    db.prepare("INSERT INTO user_role (user_id, role_id) VALUES ('u1', 'r1'), ('u2', 'r2')"),
    db.prepare("INSERT INTO email (id, address, userId, created_at, expires_at) VALUES (?, ?, 'u1', ?, ?)").bind(box, 'Legacy@' + domain, receivedAt, PERMANENT),
    db.prepare("INSERT INTO message (id, emailId, from_address, to_address, subject, content, html, type, received_at, sent_at) VALUES ('legacy-message', ?, 'sender@example.com', ?, 'Legacy message', 'test body', '<p>test</p>', NULL, ?, ?)")
      .bind(box, 'Legacy@' + domain, receivedAt, receivedAt - 1000),
    db.prepare("INSERT INTO api_keys (id, user_id, name, key, created_at, expires_at, enabled) VALUES ('old-key','u1','legacy',?, unixepoch(),unixepoch()+86400,1)").bind(oldKey),
    db.prepare("INSERT INTO api_keys (id, user_id, name, key, expires_at, enabled) VALUES ('expired-key','u1','expired','mk_expired_fixture',unixepoch()-1,1)"),
  ]);
  await applyD1Migrations(db, env.TEST_MIGRATIONS);
  await env.SITE_CONFIG.put('EMAIL_DOMAINS', domain);
  await env.SITE_CONFIG.put('TURNSTILE_SECRET_KEY', 'private-turnstile-fixture');
  await env.SITE_CONFIG.put('TURNSTILE_SITE_KEY', 'public-turnstile-fixture');
  emperorCookie = await login('holi');
  dukeCookie = await login('ri');
});

describe('MoeMail compatibility on migrated D1', () => {
  it('matches the legacy UTF-8 digest and denies wrong or modified credentials', async () => {
    expect(await legacyPasswordMatches(password, hash, 'fixture-moe-salt')).toBe(true);
    expect(await legacyPasswordMatches(password, hash, 'new-salt')).toBe(false);
    expect((await request('/api/auth/login', json('POST', { username: 'ri', password: 'incorrect-password' }), null)).status).toBe(401);
    expect((await request('/api/emails', { headers: { Cookie: emperorCookie + 'a' } }, null)).status).toBe(401);
    expect((await request('/api/emails', { headers: { 'X-User-Id': 'u1' } }, null)).status).toBe(401);
    expect((await request('/api/emails', {}, 'mk_expired_fixture')).status).toBe(401);
    expect((await request('/api/me')).status).toBe(403);
  });

  it('does not disclose Turnstile secret to API keys or Emperor sessions', async () => {
    for (const response of [await request('/api/config'), await request('/api/config', { headers: { Cookie: emperorCookie } }, null)]) {
      const body = await response.json<{ turnstile: object; emailDomains: string; maxEmails: string }>();
      expect(response.status).toBe(200);
      expect(body.turnstile).toEqual({ enabled: false, siteKey: 'public-turnstile-fixture' });
      expect(JSON.stringify(body)).not.toContain('private-turnstile-fixture');
      expect(body.emailDomains).toBe(domain);
      expect(body.maxEmails).toBe('30');
    }
  });

  it('returns 400 with readable diagnostics on malformed JSON', async () => {
    for (const [path, method, cookie] of [
      ['/api/emails/generate', 'POST', ''], ['/api/v2/emails/batch', 'POST', ''],
      ['/api/config', 'POST', emperorCookie], ['/api/auth/login', 'POST', emperorCookie],
    ]) {
      const response = await request(path, { method, body: '{name:bad}', headers: { Cookie: cookie } }, cookie ? null : oldKey);
      expect(response.status).toBe(400);
      expect(await response.json()).toEqual({ error: 'Invalid JSON body' });
    }
  });

  it('guards scans before touching any binding and restricts stats to the Emperor', async () => {
    const unavailable = new Proxy({} as Env, { get() { throw new Error('Binding accessed'); } });
    for (const path of ['/vod/player.html', '/some/evil.php', '/wp-login', '/%76od/player.html']) {
      expect((await request(path, undefined, null, unavailable)).status).toBe(404);
    }
    expect((await request('/api/v2/security/stats', { headers: { Cookie: dukeCookie } }, null)).status).toBe(403);
    const response = await request('/api/v2/security/stats', { headers: { Cookie: emperorCookie } }, null);
    expect(await response.json()).toMatchObject({ blocked: 4, paths: { vod: 2, wordpress: 1, php: 1 } });
  });

  it('keeps v1 mailbox, details, metadata and share wire shapes', async () => {
    const rows = await (await request('/api/emails')).json<{ emails: object[]; nextCursor: string | null; total: number }>();
    expect(rows).toEqual({ emails: [{ id: box, address: 'Legacy@' + domain, userId: 'u1', createdAt: new Date(receivedAt).toISOString(), expiresAt: new Date(PERMANENT).toISOString() }], nextCursor: null, total: 1 });
    const message = { id: 'legacy-message', from_address: 'sender@example.com', to_address: 'Legacy@' + domain, subject: 'Legacy message', content: 'test body', html: '<p>test</p>', received_at: receivedAt, sent_at: receivedAt - 1000 };
    expect(await (await request('/api/emails/' + box)).json()).toEqual({ messages: [message], nextCursor: null, total: 1 });
    expect(await (await request('/api/emails/' + box + '/meta')).json()).toEqual({ total: 1, latestAt: receivedAt });
    expect(await (await request('/api/emails/' + box + '/legacy-message')).json()).toEqual({ message: { ...message, type: null, sent_at: receivedAt } });
    const sharePath = '/api/emails/' + box + '/share';
    const shareResponse = await request(sharePath, json('POST', { expiresIn: 0 }));
    expect(shareResponse.status).toBe(201);
    const share = await shareResponse.json<{ id: string; token: string; emailId: string; expiresAt: null }>();
    expect(share).toMatchObject({ emailId: box, expiresAt: null });
    expect(await (await request(sharePath)).json()).toEqual({ shares: [share], total: 1 });
    const publicPath = '/api/shared/' + share.token;
    expect(await (await request(publicPath, {}, null)).json()).toEqual({ email: { id: box, address: 'Legacy@' + domain, createdAt: new Date(receivedAt).toISOString(), expiresAt: new Date(PERMANENT).toISOString() } });
    const sharedMessage = await (await request(publicPath + '/messages/legacy-message', {}, null)).json();
    expect(sharedMessage).toEqual({ message: { ...message, received_at: new Date(receivedAt).toISOString(), sent_at: new Date(receivedAt - 1000).toISOString() } });
    expect((await request(sharePath + '/' + share.id, { method: 'DELETE' })).status).toBe(200);
    expect((await request(publicPath, {}, null)).status).toBe(404);
    const newBox = await request('/api/emails/generate', json('POST', { name: 'client_test', expiryTime: 3_600_000, domain }));
    expect(newBox.status).toBe(200);
    expect(await newBox.json()).toEqual({ id: expect.any(String), email: 'client_test@' + domain });
  });

  it('paginates with the legacy base64 cursor and keeps filters account-scoped', async () => {
    const base = '/api/emails?limit=1';
    const first = await (await request(base)).json<{ emails: { id: string; createdAt: string }[]; nextCursor: string; total: number }>();
    expect(first.total).toBe(2);
    expect(JSON.parse(atob(first.nextCursor))).toEqual({ timestamp: Date.parse(first.emails[0].createdAt), id: first.emails[0].id });
    const second = await (await request(base + '&cursor=' + encodeURIComponent(first.nextCursor))).json<{ emails: { id: string }[]; nextCursor: null }>();
    expect(second.emails[0].id).toBe(box);
    expect(second.nextCursor).toBeNull();
    expect((await request(base + '&cursor=invalid')).status).toBe(400);
    expect((await request('/api/emails/' + box, { headers: { Cookie: dukeCookie } }, null)).status).toBe(403);
  });

  it('warms API key metadata and returns ETag 304 with zero D1 calls', async () => {
    for (const path of ['/api/emails/' + box, '/api/emails/' + box + '/meta', '/api/v2/feed']) {
      const initial = await request(path);
      expect(initial.status).toBe(200);
      const tag = initial.headers.get('ETag');
      expect(tag).toBeTruthy();
      const never = vi.fn(() => { throw new Error('D1 accessed'); });
      const bindings = { ...env, DB: { prepare: never, batch: never } as unknown as D1Database };
      const reused = await request(path, { headers: { 'If-None-Match': tag! } }, oldKey, bindings);
      expect(reused.status).toBe(304);
      expect(never).not.toHaveBeenCalled();
      expect((await request(path + '?cursor=different', { headers: { 'If-None-Match': tag! } })).status).not.toBe(304);
      expect((await request(path, { headers: { 'If-None-Match': tag!, Cookie: dukeCookie } }, null)).status).not.toBe(304);
    }
  });

  it('rotates a warmed legacy key and supports one-click revocation', async () => {
    const fixture = 'mk_rotatable_fixture';
    await env.DB.prepare("INSERT INTO api_keys (id, user_id, name, key, expires_at) VALUES ('rotatable', 'u1', 'rotatable', ?, unixepoch()+86400)").bind(fixture).run();
    expect((await request('/api/config', {}, fixture)).status).toBe(200);
    const ws = await request('/api/v2/ws', { headers: { Upgrade: 'websocket' } }, fixture);
    const socket = ws.webSocket!;
    socket.accept();
    const closed = new Promise<CloseEvent>(resolve => socket.addEventListener('close', resolve, { once: true }));
    const auth = { method: 'POST', headers: { Cookie: emperorCookie } };
    const result = await request('/api/api-keys/rotatable/rotate', auth, null);
    expect(result.status).toBe(200);
    expect((await closed).code).toBe(1008);
    const { key } = await result.json<{ key: string }>();
    const stored = await env.DB.prepare("SELECT key FROM api_keys WHERE id = 'rotatable'").first<string>('key');
    expect(stored).toBe('sha256:' + createHash('sha256').update(key).digest('hex'));
    expect((await request('/api/config', {}, fixture)).status).toBe(401);
    expect((await request('/api/config', {}, key)).status).toBe(200);
    expect((await request('/api/api-keys/rotatable/revoke', auth, null)).status).toBe(200);
    expect((await request('/api/config', {}, key)).status).toBe(401);
  });

  it('returns Retry-After when repeated login attempts hit the IP limit', async () => {
    const opts = json('POST', { username: 'ri', password: 'incorrect-password' });
    opts.headers = { ...opts.headers, 'CF-Connecting-IP': '192.0.2.100' };
    let result: Response | undefined;
    for (let index = 0; index < 16; index++) result = await request('/api/auth/login', opts, null);
    expect(result!.status).toBe(429);
    expect(Number(result!.headers.get('Retry-After'))).toBeGreaterThan(0);
  });

  it('validates webhook management and blocks API keys from managing callbacks', async () => {
    const path = '/api/webhook';
    const hook = { enabled: true, url: 'https://hooks.example.com/sumimail' };
    expect((await request(path, json('POST', hook))).status).toBe(403);
    expect((await request(path, json('POST', hook, dukeCookie), null)).status).toBe(200);
    const details = await request(path, { headers: { Cookie: dukeCookie } }, null);
    expect(await details.json()).toMatchObject({ ...hook, userId: 'u2', createdAt: expect.any(String), updatedAt: expect.any(String) });
    const blocked = await request(path, json('POST', { enabled: true, url: 'http://localhost:9000' }, dukeCookie), null);
    expect(blocked.status).toBe(400);
  });

  it('limits requests by API key across IPs', async () => {
    const fixture = 'mk_rate_limit_fixture';
    await env.DB.prepare("INSERT INTO api_keys (id, user_id, name, key, expires_at) VALUES ('limited', 'u1', 'limited', ?, unixepoch()+86400)").bind(fixture).run();
    const now = vi.spyOn(Date, 'now').mockReturnValue(Date.now());
    try {
      let response: Response | undefined;
      for (let index = 0; index < 241; index++) response = await request('/api/config', {}, fixture);
      expect(response!.status).toBe(429);
      expect(Number(response!.headers.get('Retry-After'))).toBeGreaterThan(0);
    } finally {
      now.mockRestore();
    }
  });
});

describe('v2 inbox and Worker events', () => {
  const entry = (name: string, expiryTime = 3_600_000) => ({ name, expiryTime, domain });
  async function batch(emails: unknown[]) {
    return request('/api/v2/emails/batch', json('POST', { emails }));
  }

  it('atomically creates up to 50 boxes and protects permanent boxes on batch deletion', async () => {
    const bulk = await batch(Array.from({ length: 50 }, (_, index) => entry('bulk-' + index, index ? 3_600_000 : 0)));
    expect(bulk.status).toBe(200);
    const { emails } = await bulk.json<{ emails: { id: string; email: string }[] }>();
    expect(emails).toHaveLength(50);
    expect((await batch([entry('rolled-back'), entry('BuLK-2')])).status).toBe(409);
    expect(await env.DB.prepare("SELECT count(*) FROM email WHERE address LIKE 'rolled-back@%'").first('count(*)')).toBe(0);
    expect((await batch(Array.from({ length: 51 }, () => entry('too-many')))).status).toBe(400);
    const boxes = emails.map(item => item.id);
    const remove = (ids: string[], forcePermanent?: boolean) => request('/api/v2/emails/batch-delete', json('POST', { ids, forcePermanent }));
    const protectedBox = await (await remove(boxes)).json<{ deletedIds: string[]; protectedIds: string[] }>();
    expect(protectedBox.deletedIds).toHaveLength(49);
    expect(protectedBox.protectedIds).toEqual([boxes[0]]);
    expect((await remove([boxes[0]], true)).status).toBe(200);
    expect(await env.DB.prepare('SELECT id FROM email WHERE id = ?').bind(boxes[0]).first()).toBeNull();
  });

  it('enforces the non-Emperor quota atomically under concurrent writes', async () => {
    const create = (start: number) => request('/api/v2/emails/batch', json('POST', { emails: Array.from({ length: 20 }, (_, i) => entry('duke-' + (start + i))) }, dukeCookie), null);
    const results = await Promise.all([create(0), create(20)]);
    expect(results.map(res => res.status).sort()).toEqual([200, 403]);
    expect(await env.DB.prepare("SELECT count(*) AS total FROM email WHERE userId = 'u2'").first('total')).toBe(20);
  });

  async function inbound(name: string, text: string) {
    const sender = 'noreply@github.com';
    const target = name + '@' + domain;
    const headers = new Headers({ From: sender, To: target, Subject: 'GitHub security code', 'Content-Type': 'text/plain' });
    const raw = new TextEncoder().encode(Array.from(headers, ([key, value]) => key + ': ' + value).join('\r\n') + '\r\n\r\n' + text);
    const setReject = vi.fn();
    const ctx = createExecutionContext();
    await worker.email({ from: sender, to: target, headers, raw: new Blob([raw]).stream(), rawSize: raw.byteLength, setReject } as unknown as ForwardableEmailMessage, env, ctx);
    await waitOnExecutionContext(ctx);
    return setReject;
  }

  it('stores MIME and OTP, updates validators and applies the feed unread filter', async () => {
    const url = '/api/v2/feed?unread=true&domain=' + domain;
    const tag = (await request(url)).headers.get('ETag');
    expect(await inbound('LEGACY', 'Your security code is 773311.')).not.toHaveBeenCalled();
    const updated = await request(url, { headers: { 'If-None-Match': tag! } });
    expect(updated.status).toBe(200);
    const { messages } = await updated.json<{ messages: { id: string; emailId: string; otp: string }[] }>();
    expect(messages[0]).toMatchObject({ emailId: box, otp: '773311', isRead: false });
    expect(await (await request('/api/v2/otp/' + box)).json()).toMatchObject({ otp: '773311', from: 'noreply@github.com', verifyLink: null });
    expect(await env.SITE_CONFIG.get('otp:box:' + box, 'json')).toMatchObject({ otp: '773311' });
    const mark = await request('/api/v2/emails/' + box + '/messages/' + messages[0].id + '/read', json('PATCH', { isRead: true }));
    expect(mark.status).toBe(200);
    const filtered = await (await request(url)).json<{ messages: { id: string }[] }>();
    expect(filtered.messages.some(message => message.id === messages[0].id)).toBe(false);
  });

  it('wakes a long wait and broadcasts to an owned WebSocket', async () => {
    const response = await request('/api/v2/ws', { headers: { Upgrade: 'websocket' } });
    expect(response.status).toBe(101);
    const socket = response.webSocket!;
    socket.accept();
    try {
      await evictDurableObject(env.INBOX_HUB!.getByName('u1'));
      const event = new Promise<MessageEvent>(resolve => socket.addEventListener('message', resolve, { once: true }));
      const stamp = Date.now();
      const pending = request('/api/v2/emails/' + box + '/wait?timeout=5&after=' + stamp);
      await new Promise(resolve => setTimeout(resolve, 100));
      await inbound('Legacy', 'Verification code: 885533');
      expect(JSON.parse(String((await event).data))).toMatchObject({ type: 'message', emailId: box, hasOtp: true });
      expect(await (await pending).json()).toMatchObject({ otp: '885533', verifyLink: null });
      expect(Date.now() - stamp).toBeLessThan(4000);
      const fallback = { ...env, REALTIME_MODE: 'etag' as const };
      expect((await request('/api/v2/ws', { headers: { Upgrade: 'websocket' } }, oldKey, fallback)).status).toBe(503);
      expect(await (await request('/api/v2/emails/' + box + '/wait?timeout=0', {}, oldKey, fallback)).json()).toMatchObject({ otp: '885533' });
    } finally {
      socket.close(1000);
    }
  });

  it('rejects mail to expired mailboxes and cron cascades through expired messages', async () => {
    const db = env.DB;
    await db.batch([
      db.prepare("INSERT INTO email VALUES ('expired', ?, 'u1', ?, ?)").bind('expired@' + domain, receivedAt, Date.now() - 1000),
      db.prepare("INSERT INTO message (id, emailId, subject, content, received_at, sent_at) VALUES ('expired-message','expired','Old','Old',?,?)").bind(receivedAt, receivedAt),
    ]);
    expect(await inbound('expired', 'Security code 123456')).toHaveBeenCalledOnce();
    const ctx = createExecutionContext();
    await worker.scheduled({} as ScheduledController, env, ctx);
    await waitOnExecutionContext(ctx);
    expect(await db.prepare("SELECT id FROM email WHERE id = 'expired'").first()).toBeNull();
    expect(await db.prepare("SELECT id FROM message WHERE id = 'expired-message'").first()).toBeNull();
    expect(await db.prepare('SELECT id FROM email WHERE id = ?').bind(box).first('id')).toBe(box);
  });
});
