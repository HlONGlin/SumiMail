import { encodeBase64 } from '../crypto';
import type { MessageRow } from '../routes/v1-mail';
import type { Env } from '../types';

export const ATTACHMENT_LIMIT = 2 * 1024 * 1024;
export const MAX_ATTACHMENTS = 8;
export const originalKey = (id: string) => 'orig/' + id + '.eml';
export const attachmentKey = (id: string, i: number) => 'att/' + id + '/' + i;

export async function collectAssets(env: Env) {
  if (!env.MAIL_ASSETS) return 0;
  const { results } = await env.DB.prepare('SELECT message_id id, attachment_count count FROM mail_asset_gc ORDER BY message_id LIMIT 100')
    .all<{ id: string; count: number }>();
  if (!results.length) return 0;
  const keys = results.flatMap(({ id, count }) => [
    originalKey(id), ...Array.from({ length: count }, (_, i) => attachmentKey(id, i)),
  ]);
  await env.MAIL_ASSETS.delete(keys);
  await env.DB.prepare('DELETE FROM mail_asset_gc WHERE message_id IN (SELECT value FROM json_each(?))')
    .bind(JSON.stringify(results.map(row => row.id))).run();
  return keys.length;
}

const cleanHeader = (value: string | null) => (value ?? '').replace(/[\x00-\x1F\x7F]+/g, ' ').trim();
const base64Lines = (value: string) => (encodeBase64(value).match(/.{1,76}/g) ?? []).join('\r\n');

function subjectHeader(subject: string) {
  const normalized = cleanHeader(subject);
  if (/^[\x20-\x7E]{0,76}$/.test(normalized)) return normalized;
  const parts = [];
  for (const chunk of normalized.match(/.{1,10}/gu) ?? []) parts.push('=?UTF-8?B?' + encodeBase64(chunk) + '?=');
  return parts.join('\r\n ');
}

export function reconstructMessage(row: MessageRow) {
  const date = new Date(row.received_at).toUTCString().replace('GMT', '+0000');
  const headers = [
    'Date: ' + date, 'From: ' + (cleanHeader(row.from_address) || 'unknown@invalid'),
    'To: ' + (cleanHeader(row.to_address) || 'undisclosed-recipients:;'),
    'Subject: ' + subjectHeader(row.subject), 'MIME-Version: 1.0',
  ];
  const part = (type: string, content: string) => 'Content-Type: text/' + type + '; charset=UTF-8\r\n' +
    'Content-Transfer-Encoding: base64\r\n\r\n' + base64Lines(content);
  if (!row.html) return headers.join('\r\n') + '\r\n' + part('plain', row.content) + '\r\n';
  const boundary = 'sumimail-' + crypto.randomUUID();
  return [...headers, 'Content-Type: multipart/alternative; boundary="' + boundary + '"', '',
    '--' + boundary, part('plain', row.content), '--' + boundary, part('html', row.html), '--' + boundary + '--', ''].join('\r\n');
}

export function download(body: BodyInit, name: string, original = false) {
  const filename = [...name.replace(/[\x00-\x1F\x7F/\\\p{Surrogate}]/gu, '_')].slice(0, 200).join('');
  const encoded = encodeURIComponent(filename).replace(/['()*]/g, char => '%' + char.charCodeAt(0).toString(16));
  return new Response(body, {
    headers: {
      'Content-Type': original ? 'message/rfc822' : 'application/octet-stream',
      'Content-Disposition': 'attachment; filename="' + (original ? 'message.eml' : 'attachment') + '"; filename*=UTF-8\'\'' + encoded,
      'Cache-Control': 'private, no-store', 'X-Content-Type-Options': 'nosniff',
    },
  });
}
