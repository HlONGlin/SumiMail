import { token } from '../crypto';
import type { Env } from '../types';
import type { Button } from './telegram-api';

export type Target = [command: string, ...args: string[]];
type Item = [text: string, value: Target | { url: string }];
export function keyboard(env: Env, owner: string, rows: Item[][]) {
  if (!rows.length) return Promise.resolve([]);
  const actions: { id: string; payload: string }[] = [];
  const buttons: Button[][] = rows.map(row => row.map(([text, value]) => {
    if (!Array.isArray(value)) return { text, ...value };
    const id = token(12);
    actions.push({ id, payload: JSON.stringify(value) });
    return { text, callback_data: id };
  }));
  if (!actions.length) return Promise.resolve(buttons);
  return env.DB.prepare(`INSERT INTO telegram_action(id, user_id, payload, expires_at)
    SELECT json_extract(value, '$.id'), ?2, json_extract(value, '$.payload'), ?3 FROM json_each(?1)`)
    .bind(JSON.stringify(actions), owner, Date.now() + 86_400_000).run().then(() => buttons);
}

export async function telegramAction(env: Env, owner: string, id: string, once = false) {
  if (!/^[A-Za-z0-9_-]{16}$/.test(id)) return null;
  const query = (once ? 'DELETE FROM telegram_action' : 'SELECT payload FROM telegram_action') +
    ' WHERE id = ? AND user_id = ? AND expires_at > ?' + (once ? ' RETURNING payload' : '');
  const payload = await env.DB.prepare(query).bind(id, owner, Date.now()).first<string>('payload');
  return payload ? JSON.parse(payload) as Target : null;
}

export function mailButtons(id: string, box: string, link: string | null, origin?: string, expanded = false): Item[][] {
  const rows: Item[][] = [
    expanded ? [['📌 邮箱转永久', ['permanent', box]]] : [['📄 展开正文', ['mail', box, id]], ['📌 邮箱转永久', ['permanent', box]]],
    [['🗑 移入回收站', ['confirm', 'trash-mail', box, id]]],
    [['🚫 拉黑发件人', ['confirm', 'block-mail', 'sender', box, id]], ['🚫 拉黑整域', ['confirm', 'block-mail', 'domain', box, id]]],
  ];
  try {
    if (link && link.length < 2048 && new URL(link).protocol === 'https:') rows.unshift([['🔗 打开验证链接', { url: link }]]);
  } catch { /* Historic messages can contain malformed links. */ }
  try {
    if (origin && new URL(origin).protocol === 'https:') {
      rows.unshift([['📨 打开原件', { url: new URL(origin).origin + '/#original/' + encodeURIComponent(box) + '/' + encodeURIComponent(id) }]]);
    }
  } catch { /* Invalid site configuration must not suppress the notification. */ }
  return rows;
}
