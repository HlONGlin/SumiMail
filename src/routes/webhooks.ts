import { Hono } from 'hono/tiny';
import { fail, jsonObject } from '../http';
import { requireAccess } from '../services/auth';
import { deliverWebhook, webhookUrl } from '../services/webhook';
import type { App } from '../types';

const webhooks = new Hono<App>();
webhooks.use('*', async (c, next) => { requireAccess(c, 'webhook'); await next(); });

webhooks.get('/', async c => {
  const row = await c.env.DB.prepare('SELECT id, user_id userId, url, enabled, created_at createdAt, updated_at updatedAt FROM webhook WHERE user_id = ? ORDER BY created_at, id LIMIT 1')
    .bind(c.get('principal').userId).first<{ id: string; userId: string; url: string; enabled: number; createdAt: number; updatedAt: number }>();
  return c.json(row ? { ...row, enabled: !!row.enabled, createdAt: new Date(row.createdAt).toISOString(), updatedAt: new Date(row.updatedAt).toISOString() } : { enabled: false, url: '' });
});

webhooks.post('/', async c => {
  const { enabled, url } = await jsonObject(c.req.raw);
  if (typeof enabled !== 'boolean' || typeof url !== 'string' || url.length > 2048 || (enabled && !webhookUrl(url))) {
    fail(400, 'An enabled webhook requires a public HTTPS URL');
  }
  const owner = c.get('principal').userId;
  const now = Date.now();
  const db = c.env.DB;
  await db.batch([
    db.prepare('UPDATE webhook SET url = ?, enabled = ?, updated_at = ? WHERE user_id = ?').bind(url, Number(enabled), now, owner),
    db.prepare('INSERT INTO webhook (id, user_id, url, enabled, created_at, updated_at) SELECT ?, ?, ?, ?, ?, ? WHERE NOT EXISTS (SELECT 1 FROM webhook WHERE user_id = ?)')
      .bind(crypto.randomUUID(), owner, url, Number(enabled), now, now, owner),
  ]);
  return c.json({ success: true });
});

webhooks.post('/test', async c => {
  const { url } = await jsonObject(c.req.raw);
  if (typeof url !== 'string' || !webhookUrl(url)) fail(400, 'A public HTTPS URL is required');
  const secret = await c.env.DB.prepare('SELECT webhook_secret FROM user_notification WHERE user_id = ?')
    .bind(c.get('principal').userId).first<string>('webhook_secret');
  if (!await deliverWebhook(url, {
    emailId: '123456789', messageId: '987654321', fromAddress: 'sender@example.com', toAddress: 'recipient@example.com',
    subject: 'Test Email', content: 'This is a test email.', html: '<p>This is a <strong>test</strong> email.</p>',
    receivedAt: '2023-03-01T12:00:00Z',
  }, secret)) fail(400, 'Failed to test webhook');
  return c.json({ success: true });
});

export { webhooks };
