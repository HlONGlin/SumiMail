/// <reference types="@cloudflare/vitest-plugin/types" />
import { SELF, applyD1Migrations, createExecutionContext, evictDurableObject, waitOnExecutionContext, type D1Migration } from 'cloudflare:test';
import { env } from 'cloudflare:workers';
import { createHash, createHmac } from 'node:crypto';
import PostalMime from 'postal-mime';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import worker from '../src/index';
import { legacyPasswordMatches } from '../src/crypto';
import { GITHUB_CALLBACK } from '../src/services/github';
import { cacheDelete, cacheGet, cachePut, L1_MS } from '../src/services/cache';
import { PERMANENT } from '../src/services/mailboxes';
import { boxOtp, publishOtp } from '../src/services/otp-cache';
import { runBot } from '../src/services/telegram-bot';
import type { Env } from '../src/types';

declare global {
  namespace Cloudflare {
    interface Env extends TestBindings {}
  }
}
interface TestBindings extends Env { TEST_MIGRATIONS: D1Migration[]; TEST_MAIL_ASSETS: R2Bucket }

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

function request(path: string, options?: RequestInit, key: string | null = oldKey, overrides?: Env, base = origin) {
  const headers = new Headers(options?.headers);
  if (!headers.has('CF-Connecting-IP')) headers.set('CF-Connecting-IP', nextIp());
  if (key) headers.set('X-API-Key', key);
  const ctx = createExecutionContext();
  const response = Promise.resolve(worker.fetch(new Request(base + path, { ...options, headers }), overrides ?? env, ctx));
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

describe('Phase 4 cache fast paths', () => {
  it('bounds L1 lifetime and size and clears both cache tiers', async () => {
    const base = 'https://l1-cache.example.org';
    const key = 'fixture';
    const now = Date.now();
    const edge = await caches.open('sumimail-v1');
    const path = base + '/__sumimail_cache__/' + key;
    await cachePut(base, key, { value: 1 }, now + 30_000);
    await edge.delete(path);
    expect(await cacheGet(base, key)).toEqual({ value: 1 });
    const clock = vi.spyOn(Date, 'now').mockReturnValue(now + L1_MS + 100);
    try { expect(await cacheGet(base, key)).toBeNull(); }
    finally { clock.mockRestore(); }
    await cachePut(base, key, { value: 2 }, Date.now() + 30_000);
    await cacheDelete(base, key);
    expect(await cacheGet(base, key)).toBeNull();
    expect(await edge.match(path)).toBeUndefined();

    await cachePut(base, key, 'oldest', Date.now() + 30_000);
    await edge.delete(path);
    for (let index = 0; index < 512; index++) await cachePut(base, 'item-' + index, index, Date.now() + 30_000);
    expect(await cacheGet(base, key)).toBeNull();
    expect(await cacheGet(base, 'item-511')).toBe(511);
  });

  it('backfills the aggregate, reads only two keys cold and picks up dashboard domain edits', async () => {
    const base = 'https://aggregate-cache.example.org';
    const key = 'SUMIMAIL_CONFIG_V1';
    const config = new Map<string, string>([['EMAIL_DOMAINS', 'first.example.org'], ['MAX_EMAILS', '42'], ['TURNSTILE_SECRET_KEY', 'private']]);
    const get = vi.fn(async (name: string, options?: { type?: string }) => {
      const value = config.get(name);
      return options?.type === 'json' && value !== undefined ? JSON.parse(value) : value ?? null;
    });
    const put = vi.fn(async (name: string, value: string) => { config.set(name, value); });
    const bindings = { ...env, SITE_CONFIG: { get, put } as unknown as KVNamespace };
    const read = (host = base) => request('/api/auth/session', {}, null, bindings, host);
    expect((await read()).status).toBe(200);
    expect(put).toHaveBeenCalledTimes(1);
    expect(JSON.parse(config.get(key)!)).toMatchObject({ MAX_EMAILS: '42' });
    expect(config.get(key)).not.toContain('private');
    get.mockClear();
    const cold = 'https://aggregate-cache-2.example.org';
    const options = { headers: { Cookie: emperorCookie } };
    const signedIn = () => request('/api/auth/session', options, null, bindings, cold);
    expect(await (await signedIn()).json()).toMatchObject({ emailDomains: 'first.example.org', maxEmails: '42' });
    expect(get.mock.calls.map(([name]) => name).sort()).toEqual(['EMAIL_DOMAINS', key]);
    config.set('EMAIL_DOMAINS', 'dashboard.example.org');
    expect(await (await signedIn()).json()).toMatchObject({ emailDomains: 'first.example.org' });
    const clock = vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 31_000);
    try { expect(await (await signedIn()).json()).toMatchObject({ emailDomains: 'dashboard.example.org' }); }
    finally { clock.mockRestore(); }
    expect(put).toHaveBeenCalledTimes(1);
  });
});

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

describe('Native Cloudflare sending', () => {
  const path = '/api/v2/admin/outbound';
  afterEach(async () => {
    await env.DB.batch([
      env.DB.prepare('DELETE FROM message WHERE id IN (SELECT id FROM outbound_attempt)'),
      env.DB.prepare('DELETE FROM outbound_attempt'),
      env.DB.prepare("UPDATE outbound_policy SET mode='off', targets='[]', cap=100, revision=0"),
    ]);
  });
  const to = 'owner@example.net';
  const options = { targets: [to], cap: 2, mode: 'verified', confirmVerified: true };
  const mail = () => ({ id: crypto.randomUUID(), to, emailId: box, subject: 'Test', text: 'Hello' });
  const send = vi.fn(async (_input: unknown) => ({ messageId: 'native-test' }));
  const bindings = () => ({ ...env, EMAIL: { send } as SendEmail });
  const save = (data: object) => request(path, json('PUT', data, emperorCookie), null, bindings());
  const post = (body: object) => request(path + '/send', json('POST', body, emperorCookie), null, bindings());
  it('starts off, requires a browser administrator and an exact verified destination', async () => {
    expect(await (await request(path, { headers: { Cookie: emperorCookie } }, null, bindings())).json()).toMatchObject({ mode: 'off', canSend: false });
    expect((await post(mail())).status).toBe(403);
    expect((await request(path, json('PUT', options, dukeCookie), null, bindings())).status).toBe(403);
    expect((await request(path, json('PUT', options), oldKey, bindings())).status).toBe(403);
    expect((await save({ ...options, confirmVerified: false })).status).toBe(400);
    expect((await save(options)).status).toBe(200);
    expect((await post({ ...mail(), to: 'external@example.net' })).status).toBe(403);
    expect((await post({ ...mail(), emailId: 'missing' })).status).toBe(404);
    expect((await post({ ...mail(), subject: 'a\r\nb' })).status).toBe(400);
    const body = mail();
    expect(await (await post(body)).json()).toEqual({ messageId: 'native-test', saved: true });
    expect(send).toHaveBeenCalledWith({ from: 'Legacy@' + domain, to, subject: 'Test', text: 'Hello' });
    expect((await post(body)).status).toBe(409);
    expect(send).toHaveBeenCalledTimes(1);
    const history = await request('/api/emails/' + box + '?type=sent', { headers: { Cookie: emperorCookie } }, null);
    expect(await history.json()).toMatchObject({ messages: [expect.objectContaining({ id: body.id, content: 'Hello' })] });
  });
  it('requires explicit paid consent and reserves the last slot atomically', async () => {
    send.mockClear();
    const paid = { mode: 'paid', cap: 1, targets: [] };
    expect((await save(paid)).status).toBe(400);
    expect((await save({ ...paid, confirmPaid: true })).status).toBe(200);
    expect((await post(mail())).status).toBe(403);
    const results = await Promise.all([1, 2].map(() => post({ ...mail(), confirmPaid: true })));
    expect(results.map(r => r.status).sort()).toEqual([200, 409]);
    expect(send).toHaveBeenCalledTimes(1);
    expect(await (await request('/api/emails/send-permission', { headers: { Cookie: emperorCookie } }, null, bindings())).json()).toEqual({ canSend: false, remainingEmails: 0 });
  });
  it('does not silently retry or save an unconfirmed submission', async () => {
    await save(options);
    send.mockRejectedValueOnce(new Error('provider failure'));
    const body = mail();
    expect((await post(body)).status).toBe(502);
    expect((await post(body)).status).toBe(409);
    expect(await env.DB.prepare('SELECT id FROM message WHERE id=?').bind(body.id).first()).toBeNull();
  });
});

describe('Phase 6 mail filters and Telegram', () => {
  const filters = '/api/v2/filters';
  const settings = '/api/v2/notifications';
  const hook = settings + '/telegram/webhook';
  const testBot = '123450:' + 'b'.repeat(32);
  const testChat = '123450';
  const secret = 'S'.repeat(43);
  function session(path: string, method = 'GET', data?: unknown, cookie = emperorCookie) {
    return request(path, data === undefined ? { method, headers: { Cookie: cookie } } : json(method, data, cookie), null);
  }
  async function rule(input: object, cookie = emperorCookie) {
    const response = await session(filters, 'POST', input, cookie);
    expect(response.status).toBe(201);
    return response.json<{ rule: { id: string; pattern: string }; moved: number }>();
  }
  async function email(from: string, subject: string, body = 'plain body', bindings: Env = env) {
    const to = 'legacy@' + domain;
    let streamed = false;
    const setReject = vi.fn();
    const raw = new TextEncoder().encode('From: ' + from + '\r\nTo: ' + to + '\r\nSubject: ' + subject + '\r\n\r\n' + body);
    const incoming = { from, to, rawSize: raw.byteLength, setReject, get raw() { streamed = true; return new Blob([raw]).stream(); } };
    const ctx = createExecutionContext();
    await worker.email(incoming as unknown as ForwardableEmailMessage, bindings, ctx);
    await waitOnExecutionContext(ctx);
    return { streamed, setReject };
  }
  async function settingsRow(owner: string, bot = testBot) {
    await env.DB.prepare("INSERT INTO user_notification(user_id, telegram_enabled, telegram_chat_id, telegram_bot_token, telegram_webhook_secret, telegram_webhook_active) VALUES (?,1,?,?,?,1)")
      .bind(owner, testChat, bot, secret).run();
  }
  function update(owner: string, payload: object, header = secret) {
    return request('/api/v2/telegram/webhook/' + owner, {
      method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Telegram-Bot-Api-Secret-Token': header }, body: JSON.stringify(payload),
    }, null);
  }
  type TelegramMessage = { text: string; parse_mode?: string; reply_markup?: { inline_keyboard: { text: string; callback_data?: string; url?: string }[][] } };
  function telegramMock() {
    const calls: { method: string; body: TelegramMessage & Record<string, unknown> }[] = [];
    const fetch = vi.spyOn(globalThis, 'fetch').mockImplementation(async (url, init) => {
      expect(String(url)).toMatch(/^https:\/\/api\.telegram\.org\/bot/);
      const method = String(url).split('/').at(-1)!;
      const body = JSON.parse(String(init?.body));
      for (const button of (body.reply_markup?.inline_keyboard ?? []).flat()) {
        if (button.callback_data !== undefined) expect(new TextEncoder().encode(button.callback_data).length).toBeLessThanOrEqual(64);
      }
      calls.push({ method, body });
      return Response.json({ ok: true });
    });
    return { calls, fetch, last: () => calls.filter(call => call.method === 'sendMessage').at(-1)?.body };
  }

  it('sleeps without losing history and only wakes for a fixed week through the designated link', async () => {
    const path = '/api/emails/' + box + '/share';
    const create = (sleep: boolean) => request(path, json('POST', { sleep }));
    const week = 604800000;
    const start = Date.now();
    const res = await create(true);
    expect(res.status).toBe(201);
    const link = await res.json<{ token: string; id: string; awakeUntil: number }>();
    expect(link.awakeUntil).toBeGreaterThanOrEqual(start + week);
    expect(link.awakeUntil).toBeLessThanOrEqual(Date.now() + week);
    expect((await create(true)).status).toBe(409);
    const normal = await (await create(false)).json<{ token: string; id: string }>();
    const url = '/api/shared/' + link.token;
    const wake = (key = link.token) => request('/api/shared/' + key + '/wake', json('POST', {}), null);
    const expire = () => env.DB.prepare('UPDATE email_share SET expires_at = 1 WHERE id = ?').bind(link.id).run();
    const receive = () => email('test@example.org', 'wake test');
    try {
      await expire();
      expect((await wake(normal.token)).status).toBe(404);
      expect(await (await request(url, {}, null)).json()).toMatchObject({ awakeUntil: 1 });
      expect((await request(url + '/messages/legacy-message', {}, null)).status).toBe(200);
      const denied = await receive();
      expect(denied.streamed).toBe(false);
      expect(denied.setReject).toHaveBeenCalledOnce();
      const before = Date.now();
      const result = await (await wake()).json<{ awakeUntil: number }>();
      expect(result.awakeUntil).toBeGreaterThanOrEqual(before + week);
      expect(result.awakeUntil).toBeLessThanOrEqual(Date.now() + week);
      expect(await (await wake()).json()).toEqual(result);
      expect((await receive()).setReject).not.toHaveBeenCalled();
      await expire();
      expect((await receive()).streamed).toBe(false);
      expect((await request(path + '/' + link.id, { method: 'DELETE' })).status).toBe(200);
      expect((await wake()).status).toBe(404);
      expect((await receive()).setReject).not.toHaveBeenCalled();
    } finally {
      for (const id of [link.id, normal.id]) await request(path + '/' + id, { method: 'DELETE' });
      await env.DB.prepare("DELETE FROM message WHERE emailId = ? AND subject = 'wake test'").bind(box).run();
    }
  });

  it('blocks envelope rules on warm KV before MIME, R2 or mail writes, with white-list priority and global authorization', async () => {
    const global = await rule({ scope: 'global', action: 'block', matchType: 'domain', pattern: ' @Examples.ORG ' });
    const allow = await rule({ action: 'allow', matchType: 'sender', pattern: 'Friend@examples.org' });
    const sender = await rule({ action: 'block', matchType: 'sender', pattern: 'robot@single.example' });
    const db = env.DB;
    const prepare = vi.fn((sql: string) => db.prepare(sql));
    const put = vi.fn();
    try {
      expect(global.rule.pattern).toBe('examples.org');
      expect((await session(filters + '?scope=global', 'GET', undefined, dukeCookie)).status).toBe(403);
      expect((await session(filters, 'POST', { scope: 'global', action: 'allow', matchType: 'domain', pattern: 'example.org' }, dukeCookie)).status).toBe(403);
      expect((await session(filters + '/' + sender.rule.id, 'DELETE', undefined, dukeCookie)).status).toBe(404);
      expect((await session(filters, 'POST', { scope: 'global', action: 'block', matchType: 'domain', pattern: '@EXAMPLES.ORG' })).status).toBe(409);
      expect(await env.SITE_CONFIG.get('filter:global', 'json')).toEqual([expect.objectContaining({ id: global.rule.id })]);
      for (const address of ['bad@examples.org', 'robot@single.example']) {
        const blocked = await email(address, 'Unused', '', {
          ...env, DB: { prepare } as unknown as D1Database, MAIL_ASSETS: { put } as unknown as R2Bucket,
        });
        expect(blocked.streamed).toBe(false);
        expect(blocked.setReject).toHaveBeenCalledWith('Sender rejected by filter');
      }
      expect(prepare.mock.calls.map(([sql]) => sql)).toEqual([
        expect.stringContaining('FROM email'), expect.stringContaining('UPDATE mail_filter_rule'),
        expect.stringContaining('FROM email'), expect.stringContaining('UPDATE mail_filter_rule'),
      ]);
      expect(put).not.toHaveBeenCalled();
      const accepted = await email('FRIEND@examples.org', 'whitelisted envelope');
      expect(accepted.streamed).toBe(true);
      expect(accepted.setReject).not.toHaveBeenCalled();
      expect(await (await session(filters + '?scope=global')).json()).toMatchObject({ rules: [expect.objectContaining({ hitCount: 1 })] });
    } finally {
      await session(filters + '/' + global.rule.id + '?scope=global', 'DELETE');
      await session(filters + '/' + allow.rule.id, 'DELETE');
      await session(filters + '/' + sender.rule.id, 'DELETE');
      await db.prepare("DELETE FROM message WHERE subject = 'whitelisted envelope'").run();
    }
  });

  it('evaluates subject rules and moves only the current account matching old mail to trash', async () => {
    const subject = await rule({ action: 'block', matchType: 'subject', pattern: 'Limited Deal' });
    const title = await rule({ action: 'allow', matchType: 'subject', pattern: 'invoice' });
    const block = await rule({ action: 'block', matchType: 'domain', pattern: '@promo.example' });
    let history: Awaited<ReturnType<typeof rule>> | undefined;
    try {
      const denied = await email('sender@other.example', 'LIMITED DEAL today');
      expect(denied.streamed).toBe(true);
      expect(denied.setReject).toHaveBeenCalledOnce();
      expect((await email('sender@promo.example', 'Invoice')).setReject).not.toHaveBeenCalled();
      expect((await email('old@history.example', 'Past Verification', 'Verification code: 754312')).setReject).not.toHaveBeenCalled();
      const tag = (await request('/api/v2/feed')).headers.get('ETag')!;
      history = await rule({ action: 'block', matchType: 'domain', pattern: '@History.EXAMPLE', trashExisting: true });
      expect(history.moved).toBe(1);
      expect((await request('/api/v2/feed', { headers: { 'If-None-Match': tag } })).status).toBe(200);
      expect(await (await request('/api/v2/search?q=Past%20Verification')).json()).toMatchObject({ total: 0 });
      expect(await (await session('/api/v2/trash')).json()).toMatchObject({ messages: [expect.objectContaining({ subject: 'Past Verification' })] });
      expect(await env.SITE_CONFIG.get(boxOtp(box))).toBeNull();
    } finally {
      for (const item of [subject, title, block, history]) if (item) await session(filters + '/' + item.rule.id, 'DELETE');
      await env.DB.prepare("DELETE FROM message WHERE subject IN ('Past Verification', 'Invoice')").run();
    }
  });

  it('registers webhook and command menu, hides secrets, and disables the webhook', async () => {
    const tg = telegramMock();
    try {
      const saved = { telegramEnabled: true, telegramChatId: testChat, telegramBotToken: testBot, telegramMode: 'all', telegramAlertEnabled: true };
      expect((await session(settings, 'POST', saved)).status).toBe(200);
      expect((await session(settings, 'POST', saved, dukeCookie)).status).toBe(403);
      expect((await session(hook, 'POST')).status).toBe(200);
      expect(tg.calls.map(({ method }) => method)).toEqual(['setMyCommands', 'setWebhook']);
      const registration = tg.calls[1].body;
      expect(registration).toMatchObject({ url: origin + '/api/v2/telegram/webhook/u1', allowed_updates: ['message', 'callback_query'] });
      expect(registration.secret_token).toMatch(/^[A-Za-z0-9_-]{43}$/);
      const state = await (await session(settings)).text();
      expect(JSON.parse(state)).toMatchObject({ telegramWebhookActive: true, telegramMode: 'all', telegramAlertEnabled: true });
      expect(state).not.toContain(testBot);
      expect(state).not.toContain(String(registration.secret_token));
      expect((await session(settings, 'POST', { ...saved, telegramChatId: '999' })).status).toBe(400);
      expect((await session(hook, 'DELETE')).status).toBe(200);
      expect(tg.calls.at(-1)?.method).toBe('deleteWebhook');
      expect(await (await session(settings)).json()).toMatchObject({ telegramWebhookActive: false });
    } finally {
      tg.fetch.mockRestore();
      await env.DB.prepare("DELETE FROM user_notification WHERE user_id = 'u1'").run();
    }
  });

  it('checks secret and chat, deduplicates inbound updates, and supports mailbox, reader, trash and filter commands', async () => {
    await settingsRow('u1');
    const tg = telegramMock();
    let serial = 7100;
    const cmd = async (text: string, updateId = ++serial) => {
      const res = await update('u1', { update_id: updateId, message: { text, chat: { id: Number(testChat) } } });
      expect(await res.json()).toEqual({ ok: true });
      return tg.last();
    };
    const click = async (name: string) => {
      const button = tg.last()?.reply_markup?.inline_keyboard.flat().find(item => item.text.includes(name));
      expect(button?.callback_data, name).toBeTruthy();
      await update('u1', { update_id: ++serial, callback_query: { id: 'cb-' + serial, data: button?.callback_data, message: { chat: { id: Number(testChat) } } } });
      expect(tg.calls.some(call => call.method === 'answerCallbackQuery' && call.body.callback_query_id === 'cb-' + serial)).toBe(true);
      return tg.last();
    };
    try {
      for (const [owner, header, id] of [['u1', 'T'.repeat(43), Number(testChat)], ['u1', secret, 999], ['absent', secret, Number(testChat)]] as const) {
        expect(await (await update(owner, { update_id: ++serial, message: { text: '/start', chat: { id } } }, header)).json()).toEqual({ ok: true });
      }
      expect(tg.calls).toHaveLength(0);
      expect((await cmd('/start'))?.reply_markup?.inline_keyboard.flat()).toHaveLength(9);
      await click('选域建箱');
      await click(domain);
      expect((await click('1 小时'))?.text).toMatch(/<code>.+@/);
      expect((await cmd('/new ' + domain + ' 1d phase6bot'))?.text).toContain('phase6bot@');
      const after = tg.calls.length;
      await cmd('/new ' + domain + ' 1d phase6bot', serial);
      expect(tg.calls).toHaveLength(after);
      expect((await cmd('/batch 2 ' + domain + ' 1h'))?.text.match(/<code>/g)).toHaveLength(2);
      expect((await cmd('/list'))?.text).toContain('phase6bot@');
      expect((await cmd('/find phase6bot'))?.text).toContain('phase6bot@');
      expect((await cmd('/note phase6bot a <b>note</b>'))?.text).toContain('&lt;b&gt;note&lt;/b&gt;');
      expect((await cmd('/share phase6bot'))?.text).toContain(origin + '/shared/');
      expect((await email('sender@phase6.example', '<i>Phase 6 & mail</i>', 'Verification code: 568321')).setReject).not.toHaveBeenCalled();
      expect(tg.last()).toMatchObject({ parse_mode: 'HTML', text: expect.stringContaining('&lt;i&gt;Phase 6 &amp; mail&lt;/i&gt;') });
      expect((await cmd('/otp phase 6'))?.text).toContain('568321');
      expect((await cmd('/inbox 1'))?.text).toContain('Phase 6 &amp; mail');
      expect((await click('Phase 6'))?.text).toContain('568321');
      expect((await click('移入回收站'))?.text).toContain('将这封');
      expect((await click('确认'))?.text).toContain('已移入回收站');
      expect((await cmd('/trash'))?.text).toContain('7 天');
      expect((await click('Phase 6'))?.text).toContain('已恢复');
      expect((await cmd('/block @phase6.example'))?.text).toContain('规则已添加');
      expect((await cmd('/blocksub <b>bad</b>'))?.text).toContain('&lt;b&gt;bad&lt;/b&gt;');
      expect((await cmd('/allow safe@phase6.example'))?.text).toContain('规则已添加');
      expect((await cmd('/rules'))?.text).toContain('safe@phase6.example');
      expect((await click('删除 safe@phase6.example'))?.text).not.toContain('safe@phase6.example');
    } finally {
      tg.fetch.mockRestore();
      const { rules } = await (await session(filters)).json<{ rules: { id: string }[] }>();
      for (const item of rules) await session(filters + '/' + item.id, 'DELETE');
      await env.DB.batch([
        env.DB.prepare("DELETE FROM user_notification WHERE user_id = 'u1'"),
        env.DB.prepare("DELETE FROM message WHERE subject = '<i>Phase 6 & mail</i>'"),
        env.DB.prepare("DELETE FROM email WHERE userId = 'u1' AND id <> ? AND created_at > ?").bind(box, Date.now() - 60_000),
      ]);
    }
  });

  it('enforces current emperor role for Telegram operations and never exposes API key values', async () => {
    await settingsRow('u1');
    await settingsRow('u2', '123451:' + 'b'.repeat(32));
    const tg = telegramMock();
    let serial = 7750;
    const action = (owner: string, id: string, callback_data?: string) => update(owner, {
      update_id: ++serial, callback_query: { id, data: callback_data, message: { chat: { id: Number(testChat) } } },
    });
    try {
      for (const [command, text] of [['stats', '垃圾拦截'], ['cleanup', '清理过期'], ['keys', 'legacy'], ['domains', domain], ['export 1', '@' + domain]]) {
        for (const owner of ['u2', 'u1']) {
          expect((await update(owner, { update_id: ++serial, message: { text: '/' + command, chat: { id: Number(testChat) } } })).status).toBe(200);
          expect(tg.last()?.text).toContain(owner === 'u2' ? '仅限 emperor' : text);
          expect(tg.last()?.text).not.toContain(oldKey);
        }
      }
      await update('u1', { update_id: ++serial, message: { text: '/keys', chat: { id: Number(testChat) } } });
      const revoke = tg.last()?.reply_markup?.inline_keyboard.flat().find(button => button.text === '吊销 legacy')?.callback_data;
      expect(revoke).toBeTruthy();
      await update('u2', { update_id: ++serial, callback_query: { id: 'foreign', data: revoke, message: { chat: { id: Number(testChat) } } } });
      expect(tg.last()?.text).toContain('按钮已过期');
      expect(await env.DB.prepare("SELECT enabled FROM api_keys WHERE id = 'old-key'").first('enabled')).toBe(1);
      await env.DB.prepare("INSERT INTO api_keys(id,user_id,name,key,enabled) VALUES('phase6-revoke','u1','phase6-only','mk_phase6_revocation_fixture',1)").run();
      await update('u1', { update_id: ++serial, message: { text: '/keys', chat: { id: Number(testChat) } } });
      const testKey = tg.last()?.reply_markup?.inline_keyboard.flat().find(button => button.text === '吊销 phase6-only')?.callback_data;
      expect(testKey).toBeTruthy();
      await action('u1', 'revoke', testKey);
      const confirmation = tg.last()?.reply_markup?.inline_keyboard.flat().find(button => button.text === '确认')?.callback_data;
      expect(confirmation).toBeTruthy();
      await action('u1', 'revoke-confirmed', confirmation);
      expect(await env.DB.prepare("SELECT enabled FROM api_keys WHERE id = 'phase6-revoke'").first('enabled')).toBe(0);
      await action('u1', 'replayed-confirmation', confirmation);
      expect(tg.last()?.text).toContain('按钮已过期');
      await update('u1', { update_id: ++serial, message: { text: '/cleanup', chat: { id: Number(testChat) } } });
      await action('u1', 'clean-confirmed', tg.last()?.reply_markup?.inline_keyboard.flat().find(button => button.text === '确认')?.callback_data);
      expect(tg.last()?.text).toContain('R2 对象键');
    } finally {
      tg.fetch.mockRestore();
      await env.DB.batch([
        env.DB.prepare("DELETE FROM user_notification WHERE user_id IN ('u1', 'u2')"),
        env.DB.prepare("DELETE FROM api_keys WHERE id = 'phase6-revoke'"),
      ]);
    }
  });

  it('returns every address from a full batch even with a long receiving domain', async () => {
    const tg = telegramMock();
    const domainName = [62, 62, 62, 62].map(length => 'x'.repeat(length)).join('.');
    const emails = Array.from({ length: 20 }, (_, index) => ({ id: String(index), email: `box-${index}@${domainName}` }));
    const call = vi.fn(async () => ({ emails }));
    try {
      await runBot({ env, principal: { kind: 'session', userId: 'u1', roles: ['emperor'], expiresAt: Infinity }, origin,
        bot: testBot, chat: testChat, call: call as unknown as Parameters<typeof runBot>[0]['call'] }, ['batch', '20', domainName, '1h']);
      expect(call).toHaveBeenCalledOnce();
      expect(tg.calls.length).toBeGreaterThan(1);
      expect(tg.calls.every(({ body }) => body.text.length <= 3500)).toBe(true);
      expect(tg.calls.flatMap(({ body }) => [...body.text.matchAll(/<code>([^<]+)<\/code>/g)].map(match => match[1])))
        .toEqual(emails.map(({ email }) => email));
    } finally {
      tg.fetch.mockRestore();
    }
  });

  it('applies push modes and forces whitelist mail through smart and OTP modes', async () => {
    await settingsRow('u1');
    const tg = telegramMock();
    const white = await rule({ action: 'allow', matchType: 'sender', pattern: 'verified@mode.example' });
    try {
      const temporary = await env.DB.prepare("INSERT INTO email(id,address,userId,created_at,expires_at) VALUES('phase6-mode',?,'u1',?,?) RETURNING id")
        .bind('phase6-mode@' + domain, Date.now(), Date.now() + 60_000).first();
      expect(temporary).toBeTruthy();
      for (const [mode, from, favorite, sent] of [
        ['smart', 'normal@mode.example', 0, false], ['smart', 'normal@mode.example', 1, true],
        ['otp', 'normal@mode.example', 1, false], ['otp', 'verified@mode.example', 0, true],
        ['all', 'normal@mode.example', 0, true], ['off', 'verified@mode.example', 1, false],
      ] as const) {
        await env.DB.batch([
          env.DB.prepare("UPDATE user_notification SET telegram_mode = ? WHERE user_id = 'u1'").bind(mode),
          env.DB.prepare("UPDATE email SET favorite = ? WHERE id = 'phase6-mode'").bind(favorite),
        ]);
        const to = 'phase6-mode@' + domain;
        const raw = new TextEncoder().encode('From: ' + from + '\r\nTo: ' + to + '\r\nSubject: Mode sample\r\n\r\nNo code.');
        const ctx = createExecutionContext();
        const before = tg.calls.length;
        await worker.email({ to, from, rawSize: raw.byteLength, raw: new Blob([raw]).stream(), setReject: vi.fn() } as unknown as ForwardableEmailMessage, env, ctx);
        await waitOnExecutionContext(ctx);
        expect(tg.calls.length - before).toBe(sent ? 1 : 0);
        if (sent) {
          const button = tg.last()?.reply_markup?.inline_keyboard.flat().find(item => item.text.includes('打开原件'));
          expect(button?.url).toMatch(/^https:\/\/sumimail\.example\.org\/#original\/phase6-mode\/[a-f0-9-]+$/);
          const id = button!.url!.split('/').at(-1);
          expect((await session('/api/emails/phase6-mode/' + id + '?view=reader')).status).toBe(200);
        }
      }
    } finally {
      tg.fetch.mockRestore();
      await session(filters + '/' + white.rule.id, 'DELETE');
      await env.DB.batch([env.DB.prepare("DELETE FROM user_notification WHERE user_id = 'u1'"), env.DB.prepare("DELETE FROM email WHERE id = 'phase6-mode'")]);
    }
  });

  it('alerts opted-in emperors at the isolate threshold and honors the cooldown', async () => {
    const db = env.DB;
    await settingsRow('u1');
    await settingsRow('u2', '123451:' + 'b'.repeat(32));
    await db.prepare('UPDATE user_notification SET telegram_alert_enabled = 1').run();
    const tg = telegramMock();
    const clock = vi.spyOn(Date, 'now').mockReturnValue(Math.floor(Date.now() / 60_000) * 60_000 + 60_000);
    try {
      for (let index = 0; index < 110; index++) {
        expect((await request('/vod/alert-count', {}, null)).status).toBe(404);
      }
      expect(tg.calls.filter(item => item.method === 'sendMessage')).toHaveLength(1);
      expect(tg.last()?.text).toContain('100 次');
    } finally {
      clock.mockRestore();
      tg.fetch.mockRestore();
      await db.prepare("DELETE FROM user_notification WHERE user_id IN ('u1', 'u2')").run();
    }
  });
});

describe('MoeMail compatibility on migrated D1', () => {
  it('bootstraps with public Turnstile fields and only recognizes signed session cookies', async () => {
    const path = '/api/auth/session';
    const anonymous = { authenticated: false, turnstile: { enabled: false, siteKey: 'public-turnstile-fixture' }, oauth: { github: false } };
    const response = await request(path);
    expect(response.status).toBe(200);
    expect(response.headers.get('Cache-Control')).toBe('no-store');
    expect(await response.json()).toMatchObject(anonymous);
    const cookie = { headers: { Cookie: emperorCookie } };
    const signedIn = await request(path, cookie, null);
    expect(signedIn.status).toBe(200);
    expect(await signedIn.json()).toMatchObject({
      authenticated: true, user: { id: 'u1', username: 'holi', name: 'holi', roles: [{ name: 'emperor' }] },
      realtimeMode: 'do', emailDomains: domain, maxEmails: '30',
    });
    expect(await (await request(path, { headers: { Cookie: emperorCookie + 'a' } }, null)).json()).toMatchObject(anonymous);
    expect(await (await request(path, cookie, null, { ...env, INBOX_HUB: undefined })).json()).toMatchObject({ realtimeMode: 'etag' });
    expect((await request('/api/me')).status).toBe(403);
  });

  it('scopes the ordinary HTTP cookie to localhost and 127.0.0.1 and clears it on logout', async () => {
    for (const base of ['http://localhost:8787', 'http://127.0.0.1:8787', 'https://localhost:8787', 'http://example.org']) {
      const local = base.startsWith('http://localhost:') || base.startsWith('http://127.0.0.1:');
      const response = await request('/api/auth/login', json('POST', { username: 'holi', password }), null, env, base);
      expect(response.status).toBe(200);
      const header = response.headers.get('Set-Cookie')!;
      expect(header.startsWith((local ? 'sumimail' : '__Host-sumimail') + '=')).toBe(true);
      expect(header.includes('; Secure')).toBe(!local);
      const cookie = header.split(';', 1)[0];
      const options = { headers: { Cookie: cookie } };
      expect(await (await request('/api/auth/session', options, null, env, base)).json()).toMatchObject({ authenticated: true });
      if (local) expect(await (await request('/api/auth/session', options, null)).json()).toMatchObject({ authenticated: false });
      const signedOut = await request('/api/auth/logout', { ...options, method: 'POST' }, null, env, base);
      expect(signedOut.headers.get('Set-Cookie')).toContain((local ? 'sumimail' : '__Host-sumimail') + '=; Max-Age=0');
    }
  });

  it('requires a Turnstile token when enabled and verifies it against the request hostname', async () => {
    const base = 'https://turnstile-fixture.example.org';
    const endpoint = 'https://challenges.cloudflare.com/turnstile/v0/siteverify';
    const loginPath = '/api/auth/login';
    const credentials = { username: 'holi', password };
    const upstream = vi.spyOn(globalThis, 'fetch');
    const config = { defaultRole: 'civilian', emailDomains: domain, adminContact: '', maxEmails: '30' };
    const update = (enabled: boolean) => request('/api/config', json('POST', {
      ...config, turnstile: { enabled, siteKey: 'public-turnstile-fixture' },
    }, emperorCookie), null, env, base);
    expect((await update(true)).status).toBe(200);
    try {
      const bootstrap = await request('/api/auth/session', {}, null, env, base);
      expect(await bootstrap.json()).toMatchObject({
        authenticated: false, turnstile: { enabled: true, siteKey: 'public-turnstile-fixture' }, oauth: { github: false },
      });
      expect((await request(loginPath, json('POST', credentials), null, env, base)).status).toBe(400);
      expect(upstream).not.toHaveBeenCalled();
      const form = json('POST', { ...credentials, turnstileToken: 'fixture-token' });
      upstream.mockResolvedValueOnce(Response.json({ success: true, hostname: 'different.example.org' }));
      expect((await request(loginPath, form, null, env, base)).status).toBe(403);
      upstream.mockResolvedValueOnce(Response.json({ success: true, hostname: new URL(base).hostname }));
      const signedIn = await request(loginPath, form, null, env, base);
      expect(signedIn.status).toBe(200);
      expect(signedIn.headers.get('Set-Cookie')).toContain('__Host-sumimail=');
      expect(upstream).toHaveBeenLastCalledWith(endpoint, expect.objectContaining({
        method: 'POST', body: new URLSearchParams({ secret: 'private-turnstile-fixture', response: 'fixture-token' }),
      }));
    } finally {
      upstream.mockRestore();
      expect((await update(false)).status).toBe(200);
    }
  });

  it('serves the SPA shell on the home and share routes while probes return 404', async () => {
    const shell = await request('/', {}, null);
    expect(shell.status).toBe(200);
    const html = await shell.text();
    expect(html).toContain('<div id="app"></div>');
    for (const path of ['/shared/mailbox-token', '/shared/message/message-token']) {
      const response = await request(path, {}, null);
      expect(response.status).toBe(200);
      expect(await response.text()).toBe(html);
    }
    for (const path of ['/vod/player.html', '/index.php', '/wp-admin/', '/shared/wp-probe', '/unknown']) {
      expect((await request(path, {}, null)).status).toBe(404);
    }
  });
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
    const access = { headers: { Cookie: emperorCookie } };
    const before = await (await request('/api/v2/security/stats', access, null)).json<{ blocked: number; paths: Record<string, number> }>();
    const unavailable = new Proxy({} as Env, { get(_target, key) { if (key !== 'SECURITY_LOG') throw new Error('Binding accessed'); } });
    for (const path of ['/vod/player.html', '/some/evil.php', '/wp-login', '/%76od/player.html']) {
      expect((await request(path, undefined, null, unavailable)).status).toBe(404);
    }
    expect((await request('/api/v2/security/stats', { headers: { Cookie: dukeCookie } }, null)).status).toBe(403);
    const response = await request('/api/v2/security/stats', { headers: { Cookie: emperorCookie } }, null);
    expect(await response.json()).toMatchObject({ blocked: before.blocked + 4, paths: {
      vod: before.paths.vod + 2, php: before.paths.php + 1, wordpress: before.paths.wordpress + 1,
    } });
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
    for (const path of ['/api/emails/' + box, '/api/emails/' + box + '/meta', '/api/v2/feed', '/api/v2/mailboxes']) {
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

describe('GitHub OAuth on the MoeMail schema', () => {
  const oauthStart = '/api/auth/github';
  const clientId = 'github-client-fixture';
  const clientSecret = 'github-secret-fixture';
  const accessToken = 'github-token-fixture';
  const bindings = { ...env, AUTH_GITHUB_ID: clientId, AUTH_GITHUB_SECRET: clientSecret };

  async function start(base = origin, settings = bindings) {
    const response = await request(oauthStart, {}, null, settings, base);
    expect(response.status).toBe(302);
    const location = new URL(response.headers.get('Location')!);
    const state = location.searchParams.get('state')!;
    const cookie = response.headers.get('Set-Cookie')!;
    return { location, state, cookie };
  }

  type Started = Awaited<ReturnType<typeof start>>;
  function callback(flow: Started, settings = bindings, base = origin) {
    const query = new URLSearchParams({ code: 'fixture-code', state: flow.state });
    return request(GITHUB_CALLBACK + '?' + query, { headers: { Cookie: flow.cookie.split(';', 1)[0] } }, null, settings, base);
  }

  function mockGitHub(user: { id: number; login: string; name?: string; email?: string }, emails?: object[]) {
    return vi.spyOn(globalThis, 'fetch').mockImplementation(async input => {
      switch (new URL(String(input)).pathname) {
        case '/login/oauth/access_token': return Response.json({ access_token: accessToken });
        case '/user': return Response.json(user);
        case '/user/emails': {
          if (emails) return Response.json(emails);
          break;
        }
      }
      throw new Error('Unexpected upstream request');
    });
  }

  function signedCookie(response: Response) {
    const cookies = response.headers.getSetCookie();
    expect(cookies.some(cookie => cookie.includes('github-state=; Max-Age=0'))).toBe(true);
    const session = cookies.find(cookie => cookie.startsWith('__Host-sumimail='));
    expect(session).toMatch(/HttpOnly.*Secure.*SameSite=Lax/);
    return session!.split(';', 1)[0];
  }

  it('publishes only OAuth availability and issues signed state with a legacy redirect URI and PKCE', async () => {
    for (const [settings, enabled] of [[bindings, true], [{ ...bindings, AUTH_GITHUB_SECRET: '' }, false]] as const) {
      const response = await request('/api/auth/session', {}, null, settings);
      expect(await response.json()).toMatchObject({ authenticated: false, turnstile: { enabled: false, siteKey: 'public-turnstile-fixture' }, oauth: { github: enabled } });
    }
    expect((await request(oauthStart, {}, null, env)).status).toBe(404);
    const { location, state, cookie } = await start();
    expect(location.origin + location.pathname).toBe('https://github.com/login/oauth/authorize');
    expect(location.searchParams.get('client_id')).toBe(clientId);
    expect(location.searchParams.get('redirect_uri')).toBe(origin + GITHUB_CALLBACK);
    expect(location.searchParams.get('scope')).toBe('read:user user:email');
    expect(location.searchParams.get('code_challenge_method')).toBe('S256');
    expect(location.searchParams.get('code_challenge')).toMatch(/^[\w-]{43}$/);
    expect(cookie).toBe('__Secure-sumimail-github-state=' + state + '; Max-Age=600; Path=' + GITHUB_CALLBACK + '; HttpOnly; Secure; SameSite=Lax');
    expect(Number(state.split('.')[1]) - Date.now()).toBeGreaterThan(590_000);
    expect(location.href).not.toContain(clientSecret);
    const local = await start('http://127.0.0.1:8787');
    expect(local.cookie).toMatch(/^sumimail-github-state=/);
    expect(local.cookie).not.toContain('; Secure');
  });

  it('clears and rejects missing, modified, expired or wrong-origin state before fetching GitHub', async () => {
    const upstream = vi.spyOn(globalThis, 'fetch');
    try {
      const flow = await start();
      const missing = await request(GITHUB_CALLBACK + '?code=fixture-code', {}, null, bindings);
      const forged = flow.state.replace(/^./, flow.state.startsWith('a') ? 'b' : 'a');
      const changedQuery = await callback({ ...flow, state: forged });
      const changedBoth = await callback({ ...flow, state: forged, cookie: flow.cookie.replace(flow.state, forged) });
      const wrongOrigin = await callback(flow, bindings, 'https://other.example.org');
      const clock = vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 600_001);
      let expired: Response;
      try { expired = await callback(flow); } finally { clock.mockRestore(); }
      for (const response of [missing, changedQuery, changedBoth, wrongOrigin, expired]) {
        expect(response.status).toBe(302);
        expect(response.headers.get('Location')).toBe('/?auth_error=oauth_state');
        expect(response.headers.getSetCookie()).toEqual([expect.stringContaining('github-state=; Max-Age=0')]);
      }
      const denied = await request(GITHUB_CALLBACK + '?error=access_denied&state=' + flow.state,
        { headers: { Cookie: flow.cookie.split(';', 1)[0] } }, null, bindings);
      expect(denied.headers.get('Location')).toBe('/?auth_error=oauth_failed');
      expect(denied.headers.get('Set-Cookie')).toContain('Max-Age=0');
      expect(upstream).not.toHaveBeenCalled();
    } finally { upstream.mockRestore(); }
  });

  it('signs the old passwordless GitHub Emperor into the original inbox and never stores the token', async () => {
    await env.DB.batch([
      env.DB.prepare("INSERT INTO user (id, name, email) VALUES ('github-legacy', NULL, 'legacy-github@example.org')"),
      env.DB.prepare("INSERT INTO user_role (user_id, role_id) VALUES ('github-legacy', 'r1')"),
      env.DB.prepare("INSERT INTO account (userId, type, provider, providerAccountId) VALUES ('github-legacy', 'oauth', 'github', '801001')"),
      env.DB.prepare("INSERT INTO email (id, address, userId, created_at, expires_at) VALUES ('github-old-box', 'old-gh@example.org', 'github-legacy', ?, ?)").bind(Date.now(), PERMANENT),
    ]);
    const upstream = mockGitHub({ id: 801001, login: 'renamed-github', email: 'changed@example.org' });
    try {
      const flow = await start();
      const response = await callback(flow);
      expect(response.status).toBe(302);
      expect(response.headers.get('Location')).toBe('/');
      const Cookie = signedCookie(response);
      const [tokenCall, userCall] = upstream.mock.calls;
      expect(upstream).toHaveBeenCalledTimes(2);
      expect(tokenCall[0]).toBe('https://github.com/login/oauth/access_token');
      expect(tokenCall[1]).toMatchObject({ method: 'POST', headers: { Accept: 'application/json' }, signal: expect.any(AbortSignal), redirect: 'error' });
      const tokenBody = tokenCall[1]!.body as URLSearchParams;
      expect(tokenBody.get('redirect_uri')).toBe(origin + GITHUB_CALLBACK);
      expect(tokenBody.get('client_secret')).toBe(clientSecret);
      expect(createHash('sha256').update(tokenBody.get('code_verifier')!).digest('base64url')).toBe(flow.location.searchParams.get('code_challenge'));
      expect(userCall[0]).toBe('https://api.github.com/user');
      expect(userCall[1]).toMatchObject({ headers: { 'User-Agent': 'SumiMail', Authorization: 'Bearer ' + accessToken }, signal: expect.any(AbortSignal) });
      expect(await (await request('/api/auth/session', { headers: { Cookie } }, null, bindings)).json()).toMatchObject({
        authenticated: true, user: { id: 'github-legacy', username: 'legacy-github@example.org', name: 'legacy-github@example.org', roles: [{ name: 'emperor' }] },
      });
      expect(await (await request('/api/v2/mailboxes', { headers: { Cookie } }, null, bindings)).json()).toMatchObject({
        mailboxes: [{ id: 'github-old-box', isPermanent: true }],
      });
      expect(await env.DB.prepare("SELECT username, password FROM user WHERE id = 'github-legacy'").first()).toEqual({ username: null, password: null });
      expect(await env.DB.prepare("SELECT access_token FROM account WHERE providerAccountId = '801001'").first()).toEqual({ access_token: null });
    } finally {
      upstream.mockRestore();
      await env.DB.prepare("DELETE FROM user WHERE id = 'github-legacy'").run();
    }
  });

  it('links the verified primary email to the original user and denies unverified claims and replacement links', async () => {
    const email = 'email-legacy@example.org';
    await env.DB.batch([
      env.DB.prepare("INSERT INTO user (id, email) VALUES ('email-legacy', ?)").bind(email),
      env.DB.prepare("INSERT INTO user_role (user_id, role_id) VALUES ('email-legacy', 'r2')"),
    ]);
    try {
      for (const [id, verified, expected] of [[801002, false, '/?auth_error=signup_disabled'], [801003, true, '/'], [801004, true, '/?auth_error=signup_disabled']] as const) {
        const upstream = mockGitHub({ id, login: 'github-email', ...(verified ? {} : { email }) }, [{ email, primary: true, verified }]);
        try {
          const response = await callback(await start());
          expect(response.headers.get('Location')).toBe(expected);
          if (expected === '/') {
            const Cookie = signedCookie(response);
            expect(await (await request('/api/auth/session', { headers: { Cookie } }, null, bindings)).json()).toMatchObject({
              user: { id: 'email-legacy', roles: [{ name: 'duke' }] },
            });
          }
        } finally { upstream.mockRestore(); }
      }
      expect((await env.DB.prepare("SELECT providerAccountId FROM account WHERE userId = 'email-legacy'").all()).results).toEqual([{ providerAccountId: '801003' }]);
    } finally { await env.DB.prepare("DELETE FROM user WHERE id = 'email-legacy'").run(); }
  });

  it('blocks signup by default and creates one account and default role across concurrent eligible callbacks', async () => {
    const accountId = 801005;
    const upstream = mockGitHub({ id: accountId, login: 'new-oauth-user', name: 'New GitHub User' }, []);
    try {
      const denied = await callback(await start());
      expect(denied.headers.get('Location')).toBe('/?auth_error=signup_disabled');
      expect(await env.DB.prepare('SELECT 1 FROM account WHERE providerAccountId = ?').bind(String(accountId)).first()).toBeNull();
      const allow = { ...bindings, ALLOW_GITHUB_SIGNUP: 'true' };
      const [first, second] = await Promise.all([start(origin, allow), start(origin, allow)]);
      const responses = await Promise.all([callback(first, allow), callback(second, allow)]);
      expect(responses.map(response => response.headers.get('Location'))).toEqual(['/', '/']);
      const users = await env.DB.prepare("SELECT id, password FROM user WHERE name = 'New GitHub User'").all<{ id: string; password: string | null }>();
      expect(users.results).toEqual([{ id: expect.any(String), password: null }]);
      const [{ id }] = users.results;
      for (const response of responses) {
        const Cookie = signedCookie(response);
        expect(await (await request('/api/auth/session', { headers: { Cookie } }, null, allow)).json()).toMatchObject({
          user: { id, username: 'New GitHub User', roles: [{ name: 'civilian' }] },
        });
      }
    } finally {
      upstream.mockRestore();
      await env.DB.prepare("DELETE FROM user WHERE name = 'New GitHub User'").run();
    }
  });
});

describe('v2 inbox and Worker events', () => {
  const entry = (name: string, expiryTime = 3_600_000) => ({ name, expiryTime, domain });
  async function batch(emails: unknown[]) {
    return request('/api/v2/emails/batch', json('POST', { emails }));
  }

  it('indexes only active owned boxes, excludes sent mail and invalidates at expiration', async () => {
    const now = Date.now();
    const path = '/api/v2/mailboxes';
    const db = env.DB;
    await db.batch([
      db.prepare("INSERT INTO email (id, address, userId, created_at, expires_at) VALUES ('index-live', ?, 'u1', ?, ?), ('index-expired', ?, 'u1', ?, ?), ('index-other', ?, 'u2', ?, ?)")
        .bind('index-live@' + domain, now, now + 10_000, 'index-expired@' + domain, now, now - 1, 'index-other@' + domain, now, now + 60_000),
      db.prepare("INSERT INTO message (id, emailId, subject, content, type, received_at, sent_at, otp_code, is_read) VALUES ('index-otp', 'index-live', '', '', 'received', ?, ?, '849217', 0), ('index-sent', 'index-live', '', '', 'sent', ?, ?, '999999', 0)")
        .bind(now, now, now + 1, now + 1),
    ]);
    try {
      const response = await request(path);
      const tag = response.headers.get('ETag')!;
      expect(tag).toMatch(new RegExp('^"' + (now + 10_000) + '\\.'));
      const { mailboxes } = await response.json<{ mailboxes: { id: string }[] }>();
      expect(mailboxes[0]).toMatchObject({ id: 'index-live', address: 'index-live@' + domain, createdAt: now, expiresAt: now + 10_000, isPermanent: false, unreadCount: 1, latestOtp: '849217' });
      expect(mailboxes.find(item => item.id === box)).toMatchObject({ isPermanent: true });
      expect(mailboxes.map(item => item.id)).not.toContain('index-expired');
      expect(mailboxes.map(item => item.id)).not.toContain('index-other');
      const clock = vi.spyOn(Date, 'now').mockReturnValue(now + 10_001);
      try {
        const expired = await request(path, { headers: { 'If-None-Match': tag } });
        expect(expired.status).toBe(200);
        expect(await expired.json()).not.toMatchObject({ mailboxes: expect.arrayContaining([expect.objectContaining({ id: 'index-live' })]) });
      } finally { clock.mockRestore(); }
    } finally { await db.prepare("DELETE FROM email WHERE id LIKE 'index-%'").run(); }
  });

  it('caps the latest active mailbox index at 500 entries', async () => {
    const now = Date.now();
    const db = env.DB;
    await db.prepare(
      "WITH RECURSIVE nums(n) AS (VALUES (1) UNION ALL SELECT n + 1 FROM nums WHERE n < 501) " +
      "INSERT INTO email (id, address, userId, created_at, expires_at) " +
      "SELECT 'cap-' || n, 'cap-' || n || '@' || ?, 'u1', ? + n, ? FROM nums",
    ).bind(domain, now, now + 60_000).run();
    try {
      const { mailboxes } = await (await request('/api/v2/mailboxes')).json<{ mailboxes: { id: string }[] }>();
      expect(mailboxes).toHaveLength(500);
      expect(mailboxes[0].id).toBe('cap-501');
      expect(mailboxes.at(-1)?.id).toBe('cap-2');
    } finally { await db.prepare("DELETE FROM email WHERE id LIKE 'cap-%'").run(); }
  });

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

  async function inbound(name: string, text: string, multipart = false, bindings: Env = env) {
    const sender = 'noreply@github.com';
    const target = name + '@' + domain;
    const headers = new Headers({ From: sender, To: target, Subject: 'GitHub security code', 'Content-Type': multipart ? 'multipart/mixed; boundary=fixture-boundary' : 'text/plain' });
    if (multipart) text = '--fixture-boundary\r\nContent-Type: text/plain\r\n\r\n' + text +
      '\r\n--fixture-boundary\r\nContent-Type: application/octet-stream\r\nContent-Disposition: attachment; filename=sample.bin\r\n' +
      'Content-Transfer-Encoding: base64\r\n\r\nYWJj\r\n--fixture-boundary--\r\n';
    const raw = new TextEncoder().encode(Array.from(headers, ([key, value]) => key + ': ' + value).join('\r\n') + '\r\n\r\n' + text);
    const setReject = vi.fn();
    const ctx = createExecutionContext();
    await worker.email({ from: sender, to: target, headers, raw: new Blob([raw]).stream(), rawSize: raw.byteLength, setReject } as unknown as ForwardableEmailMessage, bindings, ctx);
    await waitOnExecutionContext(ctx);
    return setReject;
  }

  it('hides soft-deleted mail from the list, search, public shares, downloads and OTP until restored', async () => {
    const { id } = await (await request('/api/emails/generate', json('POST', entry('phase5-delete')))).json<{ id: string }>();
    try {
      expect(await inbound('phase5-delete', 'Verification code: 445129')).not.toHaveBeenCalled();
      const m = await env.DB.prepare('SELECT id FROM message WHERE emailId = ?').bind(id).first<string>('id');
      const detail = '/api/emails/' + id + '/' + m;
      const shared = async (path: string) => (await (await request(path, json('POST', {}))).json<{ token: string }>()).token;
      const token = await shared('/api/emails/' + id + '/messages/' + m + '/share');
      const boxToken = await shared('/api/emails/' + id + '/share');
      const original = '/api/v2/emails/' + id + '/messages/' + m + '/original';
      const legacy = await request(original);
      expect(legacy.headers.get('Content-Type')).toBe('message/rfc822');
      expect((await PostalMime.parse(await legacy.arrayBuffer())).text).toContain('445129');
      const feed = '/api/v2/feed?emailId=' + id;
      const tag = (await request(feed)).headers.get('ETag')!;
      expect((await request(detail, { method: 'DELETE' })).status).toBe(200);
      for (const [path, key] of [[detail, oldKey], [original, oldKey], ['/api/shared/message/' + token, null],
        ['/api/shared/' + boxToken + '/messages/' + m, null]] as const) {
        expect((await request(path, {}, key)).status).toBe(404);
      }
      expect(await (await request('/api/shared/' + boxToken + '/messages', {}, null)).json()).toMatchObject({ total: 0 });
      expect(await (await request(feed, { headers: { 'If-None-Match': tag } })).json()).toMatchObject({ total: 0 });
      expect(await (await request('/api/v2/search?q=445129')).json()).toMatchObject({ total: 0 });
      expect(await (await request('/api/v2/otp/' + id)).json()).toMatchObject({ otp: null });
      expect(await (await request('/api/v2/trash')).json()).toMatchObject({
        messages: expect.arrayContaining([expect.objectContaining({ id: m, remainingDays: 7 })]),
      });
      const restore = '/api/v2/trash/' + m + '/restore';
      expect((await request(restore, json('POST', {}, dukeCookie), null)).status).toBe(404);
      expect((await request(restore, { method: 'POST' })).status).toBe(200);
      expect((await request('/api/shared/message/' + token, {}, null)).status).toBe(200);
      expect(await (await request('/api/v2/otp/' + id)).json()).toMatchObject({ otp: '445129' });
      expect(await (await request('/api/v2/emails/' + id + '/clear', { method: 'POST' })).json()).toEqual({ moved: 1 });
      expect((await request('/api/emails/' + id + '/meta')).status).toBe(200);
      await env.DB.prepare('UPDATE message SET deleted_at = ? WHERE id = ?').bind(Date.now() - 7 * 86_400_000 - 1000, m).run();
      expect((await request(restore, { method: 'POST' })).status).toBe(404);
      const ctx = createExecutionContext();
      await worker.scheduled({} as ScheduledController, env, ctx);
      await waitOnExecutionContext(ctx);
      expect(await env.DB.prepare('SELECT id FROM message WHERE id = ?').bind(m).first()).toBeNull();
    } finally { await request('/api/emails/' + id, { method: 'DELETE' }); }
  });

  it('moves selected received messages across owned boxes once, invalidates OTP and allows restore', async () => {
    const path = '/api/v2/feed/batch-trash';
    const boxes: string[] = [], ids: string[] = [];
    try {
      for (const prefix of ['multi-a', 'multi-b']) {
        const { id } = await (await request('/api/emails/generate', json('POST', entry(prefix)))).json<{ id: string }>();
        boxes.push(id);
        expect(await inbound(prefix, 'Verification code: 123409')).not.toHaveBeenCalled();
        ids.push((await env.DB.prepare('SELECT id FROM message WHERE emailId = ?').bind(id).first<string>('id'))!);
      }
      expect((await request(path, json('POST', { ids: [] }))).status).toBe(400);
      expect((await request(path, json('POST', { ids: Array(51).fill(ids[0]) }))).status).toBe(400);
      expect(await (await request(path, json('POST', { ids }, dukeCookie), null)).json()).toEqual({ moved: 0 });
      expect(await (await request(path, json('POST', { ids: [...ids, ids[0]] }))).json()).toEqual({ moved: 2 });
      expect(await (await request(path, json('POST', { ids }))).json()).toEqual({ moved: 0 });
      for (const id of boxes) expect(await env.SITE_CONFIG.get('otp:box:' + id)).toBeNull();
      for (const id of ids) expect((await request('/api/v2/trash/' + id + '/restore', { method: 'POST' })).status).toBe(200);
    } finally { for (const id of boxes) await request('/api/emails/' + id, { method: 'DELETE' }); }
  });

  it('purges explicitly and scopes bulk trash emptying to the authenticated owner', async () => {
    const { id } = await (await request('/api/emails/generate', json('POST', entry('phase5-purge')))).json<{ id: string }>();
    try {
      for (const code of ['413251', '413252']) {
        expect(await inbound('phase5-purge', 'Verification code: ' + code)).not.toHaveBeenCalled();
      }
      const { results } = await env.DB.prepare('SELECT id FROM message WHERE emailId = ?').bind(id).all<{ id: string }>();
      const [first, second] = results.map(row => row.id);
      expect((await request('/api/emails/' + id + '/' + first + '?permanent=1', { method: 'DELETE' })).status).toBe(200);
      expect(await (await request('/api/v2/emails/' + id + '/clear', { method: 'POST' })).json()).toEqual({ moved: 1 });
      expect(await (await request('/api/v2/trash', { method: 'DELETE', headers: { Cookie: dukeCookie } }, null)).json()).toEqual({ deleted: 0 });
      expect(await (await request('/api/v2/trash', { method: 'DELETE' })).json()).toEqual({ deleted: 1 });
      expect(await env.DB.prepare('SELECT id FROM message WHERE emailId = ?').bind(id).first()).toBeNull();
      expect((await request('/api/v2/trash/' + second + '/restore', { method: 'POST' })).status).toBe(404);
    } finally { await request('/api/emails/' + id, { method: 'DELETE' }); }
  });

  it('stores and downloads exact R2 bytes, rolls back failed D1 writes and collects assets on purge and cascade', async () => {
    const { id } = await (await request('/api/emails/generate', json('POST', entry('phase5-r2')))).json<{ id: string }>();
    const bucket = env.TEST_MAIL_ASSETS;
    const bindings = { ...env, MAIL_ASSETS: bucket };
    const collect = async () => {
      const ctx = createExecutionContext();
      await worker.scheduled({} as ScheduledController, bindings, ctx);
      await waitOnExecutionContext(ctx);
    };
    try {
      const db = { prepare: (sql: string) => sql.startsWith('INSERT INTO message') ?
        { bind: () => ({ first: async () => { throw new Error('Failed D1 insert'); } }) } : env.DB.prepare(sql) } as unknown as D1Database;
      await expect(inbound('phase5-r2', 'Verification code: 251399', true, { ...bindings, DB: db })).rejects.toThrow('Failed D1 insert');
      expect((await bucket.list()).objects).toHaveLength(0);
      expect(await inbound('phase5-r2', 'Verification code: 915334', true, bindings)).not.toHaveBeenCalled();
      const message = await env.DB.prepare('SELECT id, has_original FROM message WHERE emailId = ?').bind(id).first<{ id: string; has_original: number }>();
      expect(message!.has_original).toBe(1);
      const m = message!.id;
      const base = '/api/v2/emails/' + id + '/messages/' + m;
      const original = await request(base + '/original', {}, oldKey, bindings);
      const raw = await (await bucket.get('orig/' + m + '.eml'))!.text();
      expect(raw).toContain('boundary=fixture-boundary');
      expect(new TextDecoder().decode(await original.arrayBuffer())).toBe(raw);
      const file = await request(base + '/attachments/0', {}, oldKey, bindings);
      expect(new Uint8Array(await file.arrayBuffer())).toEqual(new Uint8Array([97, 98, 99]));
      expect(file.headers.get('Content-Disposition')).toContain('sample.bin');
      expect((await request(base + '/attachments/0')).status).toBe(404);
      expect((await request(base + '/original', { headers: { Cookie: dukeCookie } }, null, bindings)).status).toBe(404);
      expect((await request('/api/emails/' + id + '/' + m, { method: 'DELETE' })).status).toBe(200);
      expect((await request(base + '/attachments/0', {}, oldKey, bindings)).status).toBe(404);
      expect((await bucket.list()).objects).toHaveLength(2);
      expect((await request('/api/v2/trash/' + m, { method: 'DELETE' })).status).toBe(200);
      expect(await env.DB.prepare('SELECT attachment_count FROM mail_asset_gc WHERE message_id = ?').bind(m).first('attachment_count')).toBe(1);
      await collect();
      expect((await bucket.list()).objects).toHaveLength(0);
      expect(await inbound('phase5-r2', 'Verification code: 974631', true, bindings)).not.toHaveBeenCalled();
    } finally {
      await request('/api/emails/' + id, { method: 'DELETE' });
      await collect();
    }
    expect((await bucket.list()).objects).toHaveLength(0);
  });

  it('orders pinned mailboxes, protects favorites, extends atomically and creates replacements before deleting', async () => {
    const result = await (await batch([entry('phase5-fav'), entry('phase5-next')])).json<{ emails: { id: string }[] }>();
    const [favorite, next] = result.emails.map(row => row.id);
    const path = '/api/v2/emails/' + favorite;
    try {
      expect((await request(path, json('PATCH', { favorite: true, pinned: true, tags: ['work', 'work'], groupName: 'VIP' }))).status).toBe(200);
      const index = await (await request('/api/v2/mailboxes')).json<{ mailboxes: { id: string; expiresAt: number }[] }>();
      expect(index.mailboxes[0]).toMatchObject({ id: favorite, pinned: true, favorite: true, groupName: 'VIP', tags: ['work'], isEmpty: true });
      const until = index.mailboxes[0].expiresAt;
      const extend = (ids: string[]) => request('/api/v2/emails/batch-extend', json('POST', { ids, extendMs: 86_400_000 }));
      expect((await extend([favorite, 'missing'])).status).toBe(404);
      expect(await env.DB.prepare('SELECT expires_at FROM email WHERE id = ?').bind(favorite).first('expires_at')).toBe(until);
      expect(await (await extend([favorite, next])).json()).toMatchObject({ mailboxes: expect.arrayContaining([{ id: favorite, expiresAt: until + 86_400_000 }]) });
      expect(await (await request('/api/v2/emails/batch-delete', json('POST', { ids: [favorite] }))).json()).toEqual({ deletedIds: [], protectedIds: [favorite] });
      expect((await request(path + '/renew', json('POST', { domain: 'bad.example', removeOld: true }))).status).toBe(400);
      expect((await request('/api/emails/' + favorite + '/meta')).status).toBe(200);
      const replacement = await (await request('/api/v2/emails/' + next + '/renew', json('POST', { removeOld: true }))).json<{ id: string; removedOld: boolean }>();
      expect(replacement.removedOld).toBe(true);
      expect((await request('/api/emails/' + next + '/meta')).status).toBe(403);
      await request('/api/emails/' + replacement.id, { method: 'DELETE' });
      expect(await (await request('/api/v2/emails/batch-delete', json('POST', { ids: [favorite], forceProtected: true }))).json()).toMatchObject({ deletedIds: [favorite] });
    } finally {
      await request('/api/v2/emails/batch-delete', json('POST', { ids: [favorite, next], forceProtected: true }));
    }
  });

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
    const unread = await request('/api/v2/emails/' + box + '/messages/' + messages[0].id + '/read', json('PATCH', { isRead: false }));
    expect(unread.status).toBe(200);
    expect((await (await request(url)).json<{ messages: unknown[] }>()).messages).toContainEqual(expect.objectContaining({ id: messages[0].id, isRead: false }));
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
      const arrival = JSON.parse(String((await event).data));
      expect(arrival).toMatchObject({ type: 'message', emailId: box, hasOtp: true });
      expect(await (await pending).json()).toMatchObject({ otp: '885533', verifyLink: null });
      expect(Date.now() - stamp).toBeLessThan(4000);
      const fallback = { ...env, REALTIME_MODE: 'etag' as const };
      expect((await request('/api/v2/ws', { headers: { Upgrade: 'websocket' } }, oldKey, fallback)).status).toBe(503);
      expect(await (await request('/api/v2/emails/' + box + '/wait?timeout=0', {}, oldKey, fallback)).json()).toMatchObject({ otp: '885533' });
      const changed = new Promise<MessageEvent>(resolve => socket.addEventListener('message', resolve, { once: true }));
      expect((await request('/api/emails/' + box + '/' + arrival.messageId, { method: 'DELETE' })).status).toBe(200);
      expect(JSON.parse(String((await changed).data))).toEqual({ type: 'messages-changed' });
      expect((await request('/api/v2/trash/' + arrival.messageId + '/restore', { method: 'POST' })).status).toBe(200);
    } finally {
      socket.close(1000);
    }
  });

  it('extracts OTP for the opt-in reader of legacy mail and keeps classic share fields', async () => {
    const at = Date.now();
    const id = 'legacy-reader-otp';
    const path = '/api/emails/' + box + '/' + id;
    await env.DB.prepare("INSERT INTO message (id, emailId, subject, content, received_at, sent_at) VALUES (?, ?, 'Verification code', 'Your verification code is 492713', ?, ?)")
      .bind(id, box, at, at).run();
    try {
      const share = await request('/api/emails/' + box + '/messages/' + id + '/share', json('POST', { expiresIn: 60_000 }));
      expect(share.status).toBe(201);
      const { token } = await share.json<{ token: string }>();
      const shared = '/api/shared/message/' + token;
      for (const [target, key] of [[path, oldKey], [shared, null]] as const) {
        const reader = await request(target + '?view=reader', {}, key);
        expect(await reader.json()).toMatchObject({ message: { id, otp: '492713', verifyLink: null, attachments: [] } });
        const classic = await (await request(target, {}, key)).json<{ message: object }>();
        expect(classic.message).not.toHaveProperty('otp');
        expect(classic.message).not.toHaveProperty('attachments');
      }
    } finally {
      await env.DB.prepare('DELETE FROM message WHERE id = ?').bind(id).run();
    }
  });

  it('serves warm OTP and wait requests without D1 and invalidates on message and mailbox deletion', async () => {
    const { id } = await (await request('/api/emails/generate', json('POST', { name: 'hot-otp', domain }))).json<{ id: string }>();
    expect(await inbound('hot-otp', 'Verification code: 309615')).not.toHaveBeenCalled();
    const path = '/api/v2/otp/' + id;
    const initial = await request(path);
    const tag = initial.headers.get('ETag')!;
    const summary = await initial.json<{ otp: string; receivedAt: number }>();
    expect(summary.otp).toBe('309615');
    const never = vi.fn(() => { throw new Error('D1 accessed'); });
    const sentinel = { ...env, DB: { prepare: never, batch: never } as unknown as D1Database };
    expect(await (await request(path, {}, oldKey, sentinel)).json()).toEqual(summary);
    expect((await request(path, { headers: { 'If-None-Match': tag } }, oldKey, sentinel)).status).toBe(304);
    expect(await (await request('/api/v2/emails/' + id + '/wait', {}, oldKey, sentinel)).json()).toEqual(summary);
    expect(never).not.toHaveBeenCalled();
    const other = await request(path, { headers: { Cookie: dukeCookie, 'If-None-Match': tag } }, null);
    expect(other.status).toBe(403);
    expect(await (await request(path + '?after=' + summary.receivedAt)).json()).toMatchObject({ otp: null, receivedAt: null });

    const otpKey = boxOtp(id);
    const cached = await env.SITE_CONFIG.get(otpKey, 'json') as object;
    const expire = { ...env, SITE_CONFIG: { get: (key: string, options?: KVNamespaceGetOptions<'json'>) => key === otpKey
      ? Promise.resolve({ ...cached, expiresAt: Date.now() - 1, otp: '111111' })
      : options?.type === 'json' ? env.SITE_CONFIG.get(key, { type: 'json', cacheTtl: options.cacheTtl })
        : env.SITE_CONFIG.get(key, { cacheTtl: options?.cacheTtl }) } as unknown as KVNamespace };
    expect(await (await request(path, {}, oldKey, expire)).json()).toEqual(summary);

    const msg = await env.DB.prepare('SELECT id FROM message WHERE emailId = ?').bind(id).first<string>('id');
    expect((await request('/api/emails/' + id + '/' + msg, { method: 'DELETE' })).status).toBe(200);
    expect(await env.SITE_CONFIG.get(otpKey)).toBeNull();
    expect(await (await request(path, { headers: { 'If-None-Match': tag } })).json()).toMatchObject({ otp: null });
    const row = await env.DB.prepare('SELECT id, userId, address, expires_at, created_at FROM email WHERE id = ?').bind(id).first<import('../src/types').EmailRow>();
    await publishOtp(env, row!, { ...summary, from: null, verifyLink: null }, null);
    expect(await (await request(path)).json()).toMatchObject({ otp: null });
    expect((await request('/api/v2/emails/batch-delete', json('POST', { ids: [id] }))).status).toBe(200);
    expect(await env.SITE_CONFIG.get(otpKey)).toBeNull();
    expect((await request(path)).status).toBe(403);
  });

  it('persists attachment metadata and signs Webhook and Telegram notifications', async () => {
    const path = '/api/v2/notifications';
    const telegramBotToken = '123456:' + 'a'.repeat(32);
    const webhookSecret = 'signature-fixture';
    const cookie = { headers: { Cookie: emperorCookie } };
    const hook = 'https://notify.example.com/sumimail';
    const telegramEndpoint = 'https://api.telegram.org/bot' + telegramBotToken + '/sendMessage';
    expect((await request(path, json('POST', { telegramEnabled: true, telegramChatId: '-1234', telegramBotToken, webhookSecret }, emperorCookie), null)).status).toBe(200);
    expect(await (await request(path, cookie, null)).json()).toEqual({
      telegramEnabled: true, telegramChatId: '-1234', telegramTokenSet: true, webhookSigned: true,
      telegramMode: 'smart', telegramWebhookActive: false, telegramAlertEnabled: false,
    });
    expect((await request('/api/webhook', json('POST', { enabled: true, url: hook }, emperorCookie), null)).status).toBe(200);
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockImplementation(async () => Response.json({ ok: true }));
    try {
      expect(await inbound('Legacy', 'Your security code is 640921.', true)).not.toHaveBeenCalled();
      const record = await env.DB.prepare("SELECT id, attachments_json FROM message WHERE otp_code = '640921'").first<{ id: string; attachments_json: string }>();
      const attachments = [{ filename: 'sample.bin', mimeType: 'application/octet-stream', size: 3 }];
      expect(JSON.parse(record!.attachments_json)).toEqual(attachments);
      const detail = '/api/emails/' + box + '/' + record!.id;
      expect(await (await request(detail + '?view=reader')).json()).toMatchObject({ message: { attachments } });
      expect((await (await request(detail)).json<{ message: object }>()).message).not.toHaveProperty('attachments');
      const webhookCall = fetchMock.mock.calls.find(([url]) => String(url) === hook)!;
      const body = String(webhookCall[1]?.body);
      expect(new Headers(webhookCall[1]?.headers).get('X-SumiMail-Signature')).toBe('sha256=' + createHmac('sha256', webhookSecret).update(body).digest('hex'));
      expect(JSON.parse(body)).toMatchObject({ toAddress: 'Legacy@' + domain, subject: 'GitHub security code' });
      const telegram = fetchMock.mock.calls.find(([url]) => url === telegramEndpoint)!;
      expect(JSON.parse(String(telegram[1]?.body))).toMatchObject({ chat_id: '-1234', text: expect.stringContaining('640921') });
      const push = JSON.parse(String(telegram[1]?.body));
      expect(push.reply_markup.inline_keyboard.flat()).toContainEqual(expect.objectContaining({ url: expect.stringContaining(origin + '/#original/') }));
      expect((await request(path + '/telegram/test', json('POST', {}, emperorCookie), null)).status).toBe(200);
      expect(fetchMock.mock.calls.filter(([url]) => url === telegramEndpoint)).toHaveLength(2);
    } finally {
      fetchMock.mockRestore();
      await env.DB.batch([env.DB.prepare("DELETE FROM webhook WHERE user_id = 'u1'"), env.DB.prepare("DELETE FROM user_notification WHERE user_id = 'u1'")]);
    }
  });

  it('rejects mail to expired mailboxes and cron cascades through expired messages', async () => {
    const db = env.DB;
    await db.batch([
      db.prepare("INSERT INTO email (id, address, userId, created_at, expires_at) VALUES ('expired', ?, 'u1', ?, ?)").bind('expired@' + domain, receivedAt, Date.now() - 1000),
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


describe('Phase 3 administration and inbox', () => {
  const users = '/api/v2/admin/users';
  const cookieRequest = (path: string, Cookie = emperorCookie) => request(path, { headers: { Cookie } }, null);
  const adminMutation = (path: string, method: string, data: object = {}) => request(path, json(method, data, emperorCookie), null);
  const passwordPath = '/api/v2/account/password';

  it('administers only non-Emperor users and invalidates their sessions and deleted keys', async () => {
    expect((await request(users)).status).toBe(403);
    expect((await cookieRequest(users, dukeCookie)).status).toBe(403);
    const fields = { username: 'managed-fixture', password, email: 'managed@example.org', name: 'Managed Fixture', role: 'duke' };
    const created = await adminMutation(users, 'POST', fields);
    expect(created.status).toBe(201);
    const { id } = await created.json<{ id: string }>();
    const path = users + '/' + id;
    expect((await adminMutation(users, 'POST', { ...fields, username: 'MANAGED-fixture', email: 'alternate@example.org' })).status).toBe(409);
    expect((await adminMutation(users, 'POST', { ...fields, role: 'emperor' })).status).toBe(400);
    expect(await (await cookieRequest(users + '?search=Managed%20Fixture&limit=1')).json()).toEqual({
      users: [{ id, username: fields.username, email: fields.email, name: fields.name, roles: ['duke'], githubLinked: false, activeMailboxes: 0, receivedMessages: 0 }], nextOffset: null,
    });
    expect(await (await cookieRequest(users + '?limit=1')).json()).toMatchObject({ nextOffset: 1 });
    const firstCookie = await login(fields.username);
    const keyRes = await request('/api/api-keys', json('POST', { name: 'managed' }, firstCookie), null);
    expect(keyRes.status).toBe(200);
    const { key } = await keyRes.json<{ key: string }>();
    expect((await request('/api/v2/mailboxes', {}, key)).status).toBe(200);
    const oldFeed = await cookieRequest('/api/v2/feed', firstCookie);
    expect((await adminMutation(path + '/role', 'PATCH', { role: 'knight' })).status).toBe(200);
    expect((await request('/api/v2/feed', { headers: { Cookie: firstCookie, 'If-None-Match': oldFeed.headers.get('ETag')! } }, null)).status).toBe(401);
    const secondCookie = await login(fields.username);
    expect(await (await cookieRequest('/api/auth/session', secondCookie)).json()).toMatchObject({ user: { roles: [{ name: 'knight' }] } });
    expect((await adminMutation(path + '/password', 'PATCH', { password: 'changed-fixture-password' })).status).toBe(200);
    expect((await request('/api/auth/login', json('POST', { username: fields.username, password }), null)).status).toBe(401);
    const newLogin = await request('/api/auth/login', json('POST', { username: fields.username, password: 'changed-fixture-password' }), null);
    expect(newLogin.status).toBe(200);
    expect((await cookieRequest('/api/v2/feed', secondCookie)).status).toBe(401);
    for (const [suffix, method, body] of [['/role', 'PATCH', { role: 'civilian' }], ['/password', 'PATCH', { password }], ['', 'DELETE', {}]] as const) {
      expect((await adminMutation(users + '/u1' + suffix, method, body)).status).toBe(403);
    }
    expect((await adminMutation(path, 'DELETE')).status).toBe(200);
    expect((await request('/api/v2/mailboxes', {}, key)).status).toBe(401);
    expect((await cookieRequest('/api/v2/feed', newLogin.headers.get('Set-Cookie')!.split(';', 1)[0])).status).toBe(401);
    expect(await (await cookieRequest('/api/v2/admin/overview')).json()).toMatchObject({ users: expect.any(Number), permanentMailboxes: expect.any(Number), realtimeMode: 'do' });
  });

  it('lets a username-less GitHub account set a legacy password and requires it on later changes', async () => {
    await env.DB.prepare("INSERT INTO user (id, name) VALUES ('passwordless-legacy', 'GitHub Fixture')").run();
    await env.DB.prepare("INSERT INTO account (userId, type, provider, providerAccountId) VALUES ('passwordless-legacy', 'oauth', 'github', '94381')").run();
    const { issueSession } = await import('../src/services/auth');
    const { Hono } = await import('hono');
    const app = new Hono<import('../src/types').App>();
    app.get('/', async c => { await issueSession(c, 'passwordless-legacy', ['civilian'], null); return c.body(null); });
    const previous = (await app.fetch(new Request(origin), env)).headers.get('Set-Cookie')!.split(';', 1)[0];
    const change = (data: object, cookie: string) => request(passwordPath, json('POST', data, cookie), null);
    try {
      expect(await (await cookieRequest('/api/auth/session', previous)).json()).toMatchObject({ hasPassword: false, hasUsername: false, githubLinked: true });
      expect((await request(passwordPath, json('POST', { password }))).status).toBe(403);
      const set = await change({ password, username: 'passwordless-local' }, previous);
      expect(set.status).toBe(200);
      const current = set.headers.get('Set-Cookie')!.split(';', 1)[0];
      expect((await change({ password, oldPassword: 'wrong-password' }, current)).status).toBe(403);
      expect((await change({ password: 'another-password', oldPassword: password }, current)).status).toBe(200);
      expect((await change({ password, oldPassword: 'another-password' }, previous)).status).toBe(401);
      const expected = createHash('sha256').update('another-passwordfixture-moe-salt').digest('base64');
      expect(await env.DB.prepare("SELECT password FROM user WHERE id = 'passwordless-legacy'").first('password')).toBe(expected);
    } finally { await env.DB.prepare("DELETE FROM user WHERE id = 'passwordless-legacy'").run(); }
  });

  it('takes signup switches from KV, verifies Turnstile and clears the write-only secret', async () => {
    const url = '/api/auth/register';
    const fields = { username: 'registered-local', password };
    const config = { defaultRole: 'knight', emailDomains: domain, adminContact: 'admin@example.org', maxEmails: '30' };
    const upstream = vi.spyOn(globalThis, 'fetch').mockImplementation(async () => Response.json({ success: true, hostname: 'sumimail.example.org' }));
    try {
      expect((await request(url, json('POST', fields), null)).status).toBe(403);
      expect((await adminMutation('/api/config', 'POST', { ...config, allowPasswordSignup: true, allowGithubSignup: false,
        defaultExpiry: 3_600_000, siteNotice: 'Fixture notice', turnstile: { enabled: true, siteKey: 'public-key', secretKey: 'private-key' } })).status).toBe(200);
      expect(await (await request('/api/auth/session', {}, null)).json()).toMatchObject({ allowPasswordSignup: true, siteNotice: 'Fixture notice' });
      expect((await request(url, json('POST', fields), null)).status).toBe(400);
      const response = await request(url, json('POST', { ...fields, turnstileToken: 'example-token' }), null);
      expect(response.status).toBe(201);
      expect(String(upstream.mock.calls[0][0])).toContain('/siteverify');
      const Cookie = response.headers.get('Set-Cookie')!.split(';', 1)[0];
      expect(await (await cookieRequest('/api/auth/session', Cookie)).json()).toMatchObject({ defaultExpiry: 3_600_000, user: { roles: [{ name: 'knight' }] } });
      const { githubSignupAllowed } = await import('../src/services/config');
      expect(await githubSignupAllowed({ ...env, ALLOW_GITHUB_SIGNUP: 'true' })).toBe(false);
      expect(await (await request('/api/config')).text()).not.toContain('private-key');
    } finally {
      upstream.mockRestore();
      await adminMutation('/api/config', 'POST', { ...config, defaultRole: 'civilian', siteNotice: '', adminContact: '', defaultExpiry: 86_400_000,
        allowPasswordSignup: false, allowGithubSignup: false, turnstile: { enabled: false, siteKey: '', clearSecretKey: true } });
      await env.DB.prepare("DELETE FROM user WHERE username = 'registered-local'").run();
    }
    expect(await env.SITE_CONFIG.get('TURNSTILE_SECRET_KEY')).toBeNull();
    expect((await request(url, json('POST', fields), null)).status).toBe(403);
  });

  it('searches account-wide and invalidates single-box summaries on mark-all-read', async () => {
    const path = '/api/emails/' + box + '?view=feed';
    const original = await cookieRequest(path);
    const tag = original.headers.get('ETag')!;
    expect(await original.json()).toMatchObject({ messages: expect.arrayContaining([expect.objectContaining({ id: 'legacy-message' })]) });
    const never = vi.fn(() => { throw new Error('D1 accessed on conditional session'); });
    const overrides = { ...env, DB: { prepare: never } as unknown as D1Database };
    expect((await request(path, { headers: { Cookie: emperorCookie, 'If-None-Match': tag } }, null, overrides)).status).toBe(304);
    expect(never).not.toHaveBeenCalled();
    const search = '/api/v2/search?q=test%20body';
    expect(await (await request(search)).json()).toMatchObject({ messages: [expect.objectContaining({ id: 'legacy-message' })] });
    expect(await (await cookieRequest(search, dukeCookie)).json()).toMatchObject({ messages: [] });
    expect((await request('/api/v2/search')).status).toBe(400);
    const marked = await request('/api/v2/feed/mark-all-read', json('POST', {}));
    expect(await marked.json()).toMatchObject({ changed: expect.any(Number) });
    const list = await request(path, { headers: { Cookie: emperorCookie, 'If-None-Match': tag } }, null);
    expect(list.status).toBe(200);
    expect((await list.json<{ messages: { isRead: boolean }[] }>()).messages.every(item => item.isRead)).toBe(true);
    expect(await (await request('/api/v2/feed/mark-all-read', json('POST', {}))).json()).toEqual({ changed: 0 });
  });

  it('paginates permanent-box history beyond the aggregate feed limit', async () => {
    const db = env.DB;
    const now = Date.now();
    const values = ['archive-regression', 'stream-regression'];
    await db.batch([
      db.prepare("INSERT INTO email (id,address,userId,created_at,expires_at) VALUES (?, 'archive-regression@example.org', 'u1', ?, ?), (?, 'stream-regression@example.org', 'u1', ?, ?)")
        .bind(values[0], now, PERMANENT, values[1], now, PERMANENT),
      db.prepare(`WITH RECURSIVE seq(n) AS (VALUES(1) UNION ALL SELECT n+1 FROM seq WHERE n<150)
        INSERT INTO message(id,emailId,subject,content,received_at,sent_at) SELECT 'history-row-'||n,
        CASE WHEN n<=55 THEN ? ELSE ? END, 'History fixture', 'Archive body', ?+n, ?+n FROM seq`)
        .bind(values[0], values[1], now, now),
    ]);
    try {
      const all = await (await request('/api/v2/feed?limit=100')).json<{ messages: { id: string }[] }>();
      expect(all.messages.some(item => item.id === 'history-row-1')).toBe(false);
      const path = '/api/emails/' + values[0] + '?view=feed';
      const first = await (await cookieRequest(path)).json<{ messages: object[]; nextCursor: string; total: number }>();
      expect(first.messages).toHaveLength(50);
      expect(first.total).toBe(55);
      const next = await (await cookieRequest(path + '&cursor=' + encodeURIComponent(first.nextCursor))).json<{ messages: { id: string }[] }>();
      expect(next.messages.map(item => item.id)).toEqual([5, 4, 3, 2, 1].map(index => 'history-row-' + index));
    } finally { await db.prepare('DELETE FROM email WHERE id IN (?, ?)').bind(...values).run(); }
  });

  it('extends temporary mailboxes, protects permanence, saves notes and cleans expired mail', async () => {
    const created = await request('/api/emails/generate', json('POST', { domain, name: 'phase3-temporary', expiryTime: 3_600_000 }));
    expect(created.status).toBe(200);
    const { id } = await created.json<{ id: string }>();
    const path = '/api/v2/emails/' + id;
    const expiry = await env.DB.prepare('SELECT expires_at FROM email WHERE id = ?').bind(id).first<number>('expires_at');
    expect(await (await request(path, json('PATCH', { expiryTime: 3_600_000, note: 'Research' }))).json()).toMatchObject({ expiresAt: expiry! + 3_600_000, note: 'Research', isPermanent: false });
    expect((await request(path, json('PATCH', { note: 'Other account' }, dukeCookie), null)).status).toBe(404);
    expect(await (await request(path, json('PATCH', { expiryTime: 0 }))).json()).toMatchObject({ expiresAt: PERMANENT, isPermanent: true });
    expect(await (await request(path, json('PATCH', { expiryTime: 3_600_000, note: '' }))).json()).toMatchObject({ expiresAt: PERMANENT, note: null });
    expect(await (await request('/api/v2/emails/batch-delete', json('POST', { ids: [id] }))).json()).toEqual({ deletedIds: [], protectedIds: [id] });
    await env.DB.prepare("INSERT INTO email (id,address,userId,created_at,expires_at) VALUES ('phase3-expired','phase3-expired@example.org','u1',?,?)").bind(receivedAt, Date.now() - 1).run();
    expect((await request('/api/v2/admin/cleanup', json('POST', {}, dukeCookie), null)).status).toBe(403);
    expect(await (await adminMutation('/api/v2/admin/cleanup', 'POST')).json()).toEqual({ deleted: 1 });
    await request('/api/emails/' + id, { method: 'DELETE' });
  });

  it('emits pseudonymous Analytics Engine points for blocked and rate-limited requests', async () => {
    const writeDataPoint = vi.fn();
    const settings = { ...env, SECURITY_LOG: { writeDataPoint } };
    const ip = '198.51.100.27';
    expect((await request('/vod/player.html', { headers: { 'CF-Connecting-IP': ip } }, null, settings)).status).toBe(404);
    expect(writeDataPoint).toHaveBeenCalledWith({ indexes: [expect.stringMatching(/^[\w-]{20}$/)], blobs: ['vod'], doubles: [404] });
    const options = json('POST', {});
    options.headers = { 'CF-Connecting-IP': ip };
    for (let index = 0; index < 16; index++) await request('/api/auth/login', options, null, settings);
    expect(writeDataPoint).toHaveBeenLastCalledWith({ indexes: [writeDataPoint.mock.calls[0][0].indexes[0]], blobs: ['rate-login'], doubles: [429] });
    expect(JSON.stringify(writeDataPoint.mock.calls)).not.toContain(ip);
  });

  it('serves build assets and the manifest while sharing routes reach the SPA', async () => {
    const home = await SELF.fetch(origin + '/');
    const html = await home.text();
    expect(home.status).toBe(200);
    const bundle = /src="(\/assets\/[^"]+\.js)"/.exec(html)?.[1];
    expect(bundle).toBeTruthy();
    const [js, manifest, shared, probe] = await Promise.all([bundle!, '/manifest.webmanifest', '/shared/sample_token', '/vod/player.html'].map(path => SELF.fetch(origin + path)));
    expect(js.status).toBe(200);
    expect(js.headers.get('Content-Type')).toContain('javascript');
    expect(await manifest.json()).toMatchObject({ start_url: '/', display: 'standalone' });
    expect(await shared.text()).toBe(html);
    expect(probe.status).toBe(404);
  });
});
