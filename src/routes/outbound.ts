import { Hono } from 'hono/tiny';
import { fail, jsonObject } from '../http';
import { requireAccess } from '../services/auth';
import { ownedBox } from '../services/mailboxes';
import { boxVersion, publishVersion } from '../services/versions';
import type { App, Ctx } from '../types';

export const outbound = new Hono<App>();
outbound.use('*', async (c, next) => { requireAccess(c, 'admin'); await next(); });

function address(value: unknown): value is string {
  return typeof value === 'string' && value.length <= 254 && /^[a-z0-9_+%-]+(?:\.[a-z0-9_+%-]+)*@(?:[a-z0-9-]+\.)+[a-z]{2,63}$/i.test(value);
}

async function policy(c: Ctx) {
  const month = new Date().toISOString().slice(0, 7);
  const row = await c.env.DB.prepare(`SELECT mode, targets, cap, revision,
    (SELECT count(*) FROM outbound_attempt WHERE month = ?) used FROM outbound_policy WHERE id = 1`)
    .bind(month).first<{ mode: string; targets: string; cap: number; revision: number; used: number }>();
  if (!row) fail(503, 'Missing outbound policy');
  const remainingEmails = Math.max(0, row.cap - row.used);
  const bound = !!c.env.EMAIL;
  return { ...row, month, targets: JSON.parse(row.targets) as string[], bound, remainingEmails,
    canSend: bound && row.mode !== 'off' && remainingEmails > 0 };
}

export async function permission(c: Ctx) {
  const user = c.get('principal');
  if (user.kind !== 'session' || !user.roles.includes('emperor')) return c.json({ canSend: false, remainingEmails: 0 });
  const state = await policy(c);
  return c.json({ canSend: state.canSend, remainingEmails: state.canSend ? state.remainingEmails : 0 });
}

outbound.get('/', async c => c.json(await policy(c)));
outbound.put('/', async c => {
  const { mode, targets, cap, confirmPaid, confirmVerified } = await jsonObject(c.req.raw);
  if (mode !== 'off' && mode !== 'verified' && mode !== 'paid' || !Array.isArray(targets) || targets.length > 50 ||
      !targets.every(address) || typeof cap !== 'number' || !Number.isInteger(cap) || cap < 1 || cap > 100000) fail(400, 'Invalid policy');
  if (mode !== 'off' && !c.env.EMAIL) fail(503, 'Missing EMAIL binding');
  if (mode === 'paid' && confirmPaid !== true || mode === 'verified' && (!targets.length || confirmVerified !== true)) fail(400, 'Confirmation required');
  await c.env.DB.prepare('UPDATE outbound_policy SET mode=?, targets=?, cap=?, revision=revision+1 WHERE id=1')
    .bind(mode, JSON.stringify([...new Set(targets)]), cap).run();
  return c.json(await policy(c));
});

outbound.post('/send', async c => {
  const { emailId, to, subject, text, confirmPaid, id } = await jsonObject(c.req.raw);
  if (typeof emailId !== 'string' || typeof id !== 'string' || !/^[a-f0-9-]{36}$/i.test(id) || !address(to) ||
      typeof subject !== 'string' || !subject.trim() || subject.length > 200 || /[\r\n\0]/.test(subject) ||
      typeof text !== 'string' || !text.trim() || text.length > 12000) fail(400, 'Invalid message');
  const state = await policy(c);
  const { DB, EMAIL } = c.env;
  const permitted = state.mode === 'verified' ? state.targets.includes(to) : state.mode === 'paid' && confirmPaid === true;
  if (!EMAIL || !permitted) fail(403, 'Sending not permitted');
  const box = await ownedBox(c.env, c.get('principal').userId, emailId, 404, true);
  if (!address(box.address)) fail(400, 'Invalid sender');
  // Check budget and policy revision in the same statement before any external side effect.
  const reserved = await DB.prepare(`INSERT OR IGNORE INTO outbound_attempt(id, month)
    SELECT ?1, ?2 FROM outbound_policy WHERE revision=?3 AND mode!='off'
    AND (SELECT count(*) FROM outbound_attempt WHERE month=?2) < cap`)
    .bind(id, state.month, state.revision).run();
  if (!reserved.meta.changes) fail(409, 'Duplicate, changed policy or exhausted budget');
  let messageId: string;
  try { ({ messageId } = await EMAIL.send({ from: box.address, to, subject, text })); }
  catch { fail(502, 'Cloudflare 未确认发送，请先检查发信日志、套餐与域名验证。'); }
  let saved = true;
  try {
    await DB.prepare(`INSERT INTO message(id,emailId,from_address,to_address,subject,content,type,received_at,sent_at,is_read)
      VALUES(?,?,?,?,?,?,'sent',?7,?7,1)`).bind(id, emailId, box.address, to, subject, text, Date.now()).run();
    c.executionCtx.waitUntil(publishVersion(c.env, [boxVersion(emailId)]));
  } catch { saved = false; }
  return c.json({ messageId, saved });
});
