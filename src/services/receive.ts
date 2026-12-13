import PostalMime from 'postal-mime';
import type { EmailRow, Env, OtpSummary } from '../types';
import { inboxHub } from './inbox-hub';
import { EMAIL_COLUMNS, PERMANENT } from './mailboxes';
import { extractOtp } from './otp';
import { invalidateOtp, otpRevision, publishOtp } from './otp-cache';
import { boxVersion, publishVersion, userVersion } from './versions';
import { notify } from './notifications';
import type { WebhookMessage } from './webhook';
import { attachmentKey, ATTACHMENT_LIMIT, collectAssets, MAX_ATTACHMENTS, originalKey } from './mail-assets';
import { TRASH_RETENTION } from './trash';

const MAX_RAW_SIZE = 4 * 1024 * 1024;

async function background(tasks: Promise<unknown>[]) {
  const results = await Promise.allSettled(tasks);
  if (results.some(result => result.status === 'rejected')) console.error('Inbox background operation failed');
}

export async function receive(message: ForwardableEmailMessage, env: Env, ctx: ExecutionContext) {
  if (message.rawSize > MAX_RAW_SIZE) return message.setReject('Message exceeds the supported size');
  const receivedAt = Date.now();
  const box = await env.DB.prepare('SELECT ' + EMAIL_COLUMNS + ' FROM email WHERE lower(address) = lower(?) AND expires_at > ? ORDER BY created_at, id LIMIT 1')
    .bind(message.to, receivedAt).first<EmailRow>();
  if (!box) return message.setReject('Mailbox is unavailable');
  const bucket = env.MAIL_ASSETS;
  const raw = bucket ? await new Response(message.raw).arrayBuffer() : null;
  if (raw && raw.byteLength > MAX_RAW_SIZE) return message.setReject('Message exceeds the supported size');
  const parsed = await PostalMime.parse(raw ?? message.raw, { maxNestingDepth: 32, maxHeadersSize: 64 * 1024 });
  const subject = (parsed.subject || '(无主题)').slice(0, 4096);
  const content = (parsed.text ?? '').slice(0, 120_000);
  const html = (parsed.html ?? '').slice(0, 120_000);
  const { otp, verifyLink } = extractOtp({ from: message.from, subject, text: content, html });
  const summary: OtpSummary = { otp, verifyLink, from: message.from, receivedAt };
  const attachments = parsed.attachments.map(({ filename, mimeType, content }): { filename: string | null; mimeType: string; size: number; downloadable?: boolean } => ({
    filename, mimeType, size: typeof content === 'string' ? new TextEncoder().encode(content).length : content.byteLength,
  }));
  const hasOtp = !!(summary.otp || summary.verifyLink);
  const revision = hasOtp ? await otpRevision(env, box.id).catch(() => undefined) : undefined;
  const messageId = crypto.randomUUID();
  let hasOriginal = false;
  const stored: string[] = [];
  async function rollback() {
    if (!bucket || !stored.length) return;
    try { await bucket.delete(stored); }
    catch {
      await env.DB.prepare('INSERT OR IGNORE INTO mail_asset_gc VALUES (?, ?)').bind(messageId, Math.min(attachments.length, MAX_ATTACHMENTS)).run();
    }
  }
  if (bucket && raw) {
    const upload = async (key: string, data: string | ArrayBuffer | Uint8Array) => { stored.push(key); await bucket.put(key, data); };
    const writes = await Promise.allSettled([
      upload(originalKey(messageId), raw),
      ...attachments.slice(0, MAX_ATTACHMENTS).map(async (file, index) => {
        if (file.size > ATTACHMENT_LIMIT) return;
        await upload(attachmentKey(messageId, index), parsed.attachments[index].content);
        file.downloadable = true;
      }),
    ]);
    hasOriginal = writes.every(write => write.status === 'fulfilled');
    if (!hasOriginal) {
      await rollback().catch(() => console.error('Mail asset rollback failed'));
      stored.length = 0;
      for (const file of attachments) delete file.downloadable;
    }
  }
  const result = await env.DB.prepare(`INSERT INTO message (id, emailId, from_address, to_address, subject, content, html, type, received_at, sent_at, otp_code, verify_link, attachments_json, has_original)
    SELECT ?, id, ?, ?, ?, ?, ?, 'received', ?, ?, ?, ?, ?, ? FROM email WHERE id = ? AND expires_at > ?
    RETURNING (SELECT expires_at FROM email WHERE email.id = message.emailId) expiresAt`)
    .bind(messageId, message.from, box.address, subject, content, html, receivedAt, receivedAt, summary.otp, summary.verifyLink, attachments.length ? JSON.stringify(attachments) : null, Number(hasOriginal), box.id, Date.now()).first<{ expiresAt: number }>().catch(async error => {
      await rollback().catch(() => console.error('Mail asset rollback failed'));
      throw error;
    });
  if (!result) {
    await rollback();
    return message.setReject('Mailbox is unavailable');
  }
  const keys = [boxVersion(box.id)];
  if (box.userId) keys.push(userVersion(box.userId));
  const tasks: Promise<unknown>[] = [publishVersion(env, keys)];
  if (revision !== undefined) tasks.push(publishOtp(env, { ...box, expires_at: result.expiresAt }, summary, revision));
  if (box.userId) {
    const hub = inboxHub(env, box.userId);
    if (hub) tasks.push(hub.announce({ emailId: box.id, messageId, receivedAt, hasOtp }));
    const payload: WebhookMessage = {
      emailId: box.id, messageId, fromAddress: message.from, toAddress: box.address,
      subject, content, html, receivedAt: new Date(receivedAt).toISOString(),
    };
    tasks.push(notify(env, box.userId, payload, summary.otp));
  }
  ctx.waitUntil(background(tasks));
}

export async function cleanup(env: Env, ctx: Pick<ExecutionContext, 'waitUntil'>, now = Date.now(), all = false): Promise<number> {
  let deleted = 0;
  do {
    const count = await cleanupBatch(env, ctx, now);
    deleted += count;
    if (count < 100) break;
  } while (all);
  await env.DB.prepare('DELETE FROM message WHERE id IN (SELECT id FROM message WHERE deleted_at <= ? ORDER BY deleted_at LIMIT 500)')
    .bind(now - TRASH_RETENTION).run();
  await collectAssets(env);
  return deleted;
}

async function cleanupBatch(env: Env, ctx: Pick<ExecutionContext, 'waitUntil'>, now: number) {
  const result = await env.DB.prepare(`DELETE FROM email WHERE id IN (
    SELECT id FROM email WHERE expires_at <= ? AND expires_at < ? ORDER BY expires_at LIMIT 100
  ) RETURNING id, userId`).bind(now, PERMANENT).all<{ id: string; userId: string | null }>();
  if (!result.results.length) return 0;
  const owners = new Map<string, string[]>();
  const invalidations = result.results.map(({ id }) => invalidateOtp(env, id));
  for (const { id, userId } of result.results) {
    if (userId) {
      const ids = owners.get(userId) ?? [];
      ids.push(id);
      owners.set(userId, ids);
    }
  }
  // The signed validator already expired at each box's expiry time.
  ctx.waitUntil(background([...invalidations, ...[...owners].flatMap(([userId, ids]) => {
    const hub = inboxHub(env, userId);
    return hub ? [hub.forget(ids)] : [];
  })]));
  return result.results.length;
}
