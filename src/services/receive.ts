import PostalMime from 'postal-mime';
import type { EmailRow, Env, OtpSummary } from '../types';
import { inboxHub } from './inbox-hub';
import { EMAIL_COLUMNS, PERMANENT } from './mailboxes';
import { extractOtp } from './otp';
import { boxVersion, publishOtp, publishVersion, userVersion } from './versions';
import { deliverWebhook, type WebhookMessage } from './webhook';

const MAX_RAW_SIZE = 4 * 1024 * 1024;

async function webhook(env: Env, owner: string, message: WebhookMessage) {
  const hook = await env.DB.prepare('SELECT url FROM webhook WHERE user_id = ? AND enabled = 1 ORDER BY created_at, id LIMIT 1')
    .bind(owner).first<string>('url');
  if (hook && !await deliverWebhook(hook, message)) console.error('Webhook delivery failed');
}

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
  const parsed = await PostalMime.parse(message.raw, { maxNestingDepth: 32, maxHeadersSize: 64 * 1024 });
  const subject = (parsed.subject || '(无主题)').slice(0, 4096);
  const content = (parsed.text ?? '').slice(0, 120_000);
  const html = (parsed.html ?? '').slice(0, 120_000);
  const summary: OtpSummary = { ...extractOtp({ from: message.from, subject, text: content, html }), from: message.from, receivedAt };
  const hasOtp = !!(summary.otp || summary.verifyLink);
  const messageId = crypto.randomUUID();
  const result = await env.DB.prepare(`INSERT INTO message (id, emailId, from_address, to_address, subject, content, html, type, received_at, sent_at, otp_code, verify_link)
    SELECT ?, id, ?, ?, ?, ?, ?, 'received', ?, ?, ?, ? FROM email WHERE id = ? AND expires_at > ?`)
    .bind(messageId, message.from, box.address, subject, content, html, receivedAt, receivedAt, summary.otp, summary.verifyLink, box.id, Date.now()).run();
  if (!result.meta.changes) return message.setReject('Mailbox is unavailable');
  const keys = [boxVersion(box.id)];
  if (box.userId) keys.push(userVersion(box.userId));
  const tasks: Promise<unknown>[] = [publishVersion(env, keys)];
  if (hasOtp) tasks.push(publishOtp(env, box.id, summary));
  if (box.userId) {
    const hub = inboxHub(env, box.userId);
    if (hub) tasks.push(hub.announce({ emailId: box.id, messageId, receivedAt, hasOtp }));
    tasks.push(webhook(env, box.userId, {
      emailId: box.id, messageId, fromAddress: message.from, toAddress: box.address,
      subject, content, html, receivedAt: new Date(receivedAt).toISOString(),
    }));
  }
  ctx.waitUntil(background(tasks));
}

export async function cleanup(env: Env, ctx: ExecutionContext, now = Date.now()) {
  const result = await env.DB.prepare(`DELETE FROM email WHERE id IN (
    SELECT id FROM email WHERE expires_at <= ? AND expires_at < ? ORDER BY expires_at LIMIT 100
  ) RETURNING id, userId`).bind(now, PERMANENT).all<{ id: string; userId: string | null }>();
  if (!result.results.length) return;
  const owners = new Map<string, string[]>();
  for (const { id, userId } of result.results) {
    if (userId) {
      const ids = owners.get(userId) ?? [];
      ids.push(id);
      owners.set(userId, ids);
    }
  }
  // The signed validator already expired at each box's expiry time.
  ctx.waitUntil(background([...owners].flatMap(([userId, ids]) => {
    const hub = inboxHub(env, userId);
    return hub ? [hub.forget(ids)] : [];
  })));
}
