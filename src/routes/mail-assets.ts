import { Hono } from 'hono/tiny';
import { fail } from '../http';
import { attachmentKey, download, MAX_ATTACHMENTS, originalKey, reconstructMessage } from '../services/mail-assets';
import { LIVE, MESSAGE_BODY, ownedBox } from '../services/mailboxes';
import type { App, Ctx } from '../types';
import type { MessageRow } from './v1-mail';

export const mailAssets = new Hono<App>();
const base = '/emails/:emailId/messages/:messageId';

async function message<T>(c: Ctx, columns: string) {
  const emailId = c.req.param('emailId')!;
  await ownedBox(c.env, c.get('principal').userId, emailId, 404, true);
  const row = await c.env.DB.prepare('SELECT ' + columns + ' FROM message WHERE emailId = ? AND id = ? AND ' + LIVE)
    .bind(emailId, c.req.param('messageId')).first<T>();
  if (!row) fail(404, 'Message not found');
  return row;
}

mailAssets.get(base + '/original', async c => {
  const row = await message<MessageRow & { has_original: number }>(c, MESSAGE_BODY + ', has_original');
  const original = row.has_original && await c.env.MAIL_ASSETS?.get(originalKey(row.id));
  return download(original ? original.body : reconstructMessage(row), 'message.eml', true);
});

mailAssets.get(base + '/attachments/:index', async c => {
  const parameter = c.req.param('index') ?? '';
  const index = Number(parameter);
  if (!c.env.MAIL_ASSETS || !/^\d+$/.test(parameter) || index >= MAX_ATTACHMENTS) fail(404, 'Attachment unavailable');
  const row = await message<{ id: string; has_original: number; attachments_json: string | null }>(c, 'id, has_original, attachments_json');
  const file = row.attachments_json && JSON.parse(row.attachments_json)[index];
  if (!row.has_original || !file?.downloadable) fail(404, 'Attachment unavailable');
  const object = await c.env.MAIL_ASSETS.get(attachmentKey(row.id, index));
  if (!object) fail(404, 'Attachment unavailable');
  return download(object.body, file.filename || 'attachment');
});
