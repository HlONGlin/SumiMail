import { fail } from '../http';
import type { Env, SqlValue } from '../types';
import { PERMANENT, RECEIVED } from './mailboxes';
import { clip, code, html } from './telegram-api';
import type { keyboard, Target } from './telegram-buttons';

export type BotContext = { env: Env; owner: string };
type Row = Parameters<typeof keyboard>[2][number];
type Box = { id: string; address: string; expiresAt: number; favorite: number; pinned: number; note: string | null; unread: number };
const BOX = 'e.id, e.address, e.expires_at expiresAt, e.favorite, e.pinned, e.note';
const MAIL = 'm.id, m.emailId, e.address, m.from_address sender, m.subject, m.received_at receivedAt, m.otp_code otp';
const FROM = ' FROM message m JOIN email e ON e.id = m.emailId WHERE e.userId = ? AND e.expires_at > ? AND ' + RECEIVED;
type Mail = { id: string; emailId: string; address: string; sender: string | null; subject: string; receivedAt: number; otp: string | null };
const SIZE = 8;
const pageNumber = (value: string) => Math.max(1, Math.min(10_000, Math.trunc(Number(value) || 1)));

export const PUBLIC_BOX_TIME = (at: number) => at >= PERMANENT ? '永久' : '到期 ' + new Date(at).toISOString().slice(0, 16).replace('T', ' ') + ' UTC';
const label = (value: string) => clip(value, 50);

export async function botMailbox({ env, owner }: BotContext, value: string, exact = false) {
  if (!value) fail(400, '请提供邮箱前缀或 ID。');
  const db = env.DB;
  const base = 'SELECT ' + BOX + ' FROM email e WHERE e.userId = ?1 AND e.expires_at > ?2 AND ';
  const now = Date.now();
  const selected = await db.prepare(base + (exact ? 'e.id = ?3' : '(e.id = ?3 OR lower(e.address) = ?4)'))
    .bind(owner, now, value, ...(exact ? [] : [value.toLowerCase()])).first<Box>();
  if (selected) return selected;
  if (exact) fail(404, '邮箱不存在或已到期。');
  const { results } = await db.prepare(base + 'instr(lower(e.address), ?3) = 1 LIMIT 2').bind(owner, now, value.toLowerCase()).all<Box>();
  if (results.length > 1) fail(409, '邮箱前缀匹配多个地址，请输入完整地址或 ID。');
  if (!results.length) fail(404, '邮箱不存在或已到期。');
  return results[0];
}

function pagination(rows: Row[], page: number, count: number, target: (next: string) => Target) {
  const buttons: Row = [];
  if (page > 1) buttons.push(['‹ 上一页', target(String(page - 1))]);
  if (count > SIZE) buttons.push(['下一页 ›', target(String(page + 1))]);
  if (buttons.length) rows.push(buttons);
}

export async function messageList({ env, owner }: BotContext, command: string, a: string, b: string) {
  const box = command === 'box-inbox' ? a : '';
  const page = pageNumber(box ? b : a);
  const filters: SqlValue[] = [owner, Date.now()];
  if (box) filters.push(box);
  const { results } = await env.DB.prepare('SELECT ' + MAIL + FROM +
    (command === 'unread' ? ' AND m.is_read = 0' : box ? ' AND e.id = ?' : '') +
    ' ORDER BY m.received_at DESC, m.id DESC LIMIT ? OFFSET ?').bind(...filters, SIZE + 1, (page - 1) * SIZE).all<Mail>();
  const visible = results.slice(0, SIZE);
  const rows: Row[] = visible.map((mail, index) => [[label((index + 1) + '. ' + (mail.subject || '无主题')), ['mail', mail.emailId, mail.id]]]);
  pagination(rows, page, results.length, next => box ? [command, box, next] : [command, next]);
  return {
    text: visible.length ? '📬 第 ' + page + ' 页\n' + visible.map((mail, index) =>
      (index + 1) + '. ' + html(mail.subject || '无主题', 120) + ' · ' + html(mail.sender, 80) + '\n' + html(mail.address, 120)).join('\n') : '此页暂无邮件。',
    rows,
  };
}

export async function otpList({ env, owner }: BotContext, query: string) {
  const q = query.trim().toLowerCase().slice(0, 254);
  const { results } = await env.DB.prepare('SELECT ' + MAIL + FROM + ' AND otp_code IS NOT NULL' +
    (q ? ' AND (instr(lower(e.address), ?) OR instr(lower(m.subject), ?) OR instr(lower(m.from_address), ?) OR instr(m.otp_code, ?))' : '') +
    ' ORDER BY m.received_at DESC, m.id DESC LIMIT 5').bind(owner, Date.now(), ...(q ? [q, q, q, q] : [])).all<Mail>();
  return results.map(msg => code(msg.otp) + ' · ' + html(msg.address, 150) + ' · ' + html(msg.subject, 100)).join('\n') || '暂无匹配的验证码。';
}

export async function boxList({ env, owner }: BotContext, command: string, a: string, b: string) {
  const query = command === 'find' ? a.toLowerCase().slice(0, 254) : '';
  if (command === 'find' && !query) return { text: '用法 /find <关键词>', rows: [] };
  const page = pageNumber(command === 'find' ? b : a);
  const { results } = await env.DB.prepare('SELECT ' + BOX +
    ', (SELECT count(*) FROM message WHERE emailId = e.id AND is_read = 0 AND ' + RECEIVED + ') unread' +
    ' FROM email e WHERE e.userId = ? AND e.expires_at > ?' + (command === 'pinned' ? ' AND e.pinned = 1' : '') +
    (query ? " AND instr(lower(e.address || ' ' || coalesce(e.note, '') || ' ' || e.group_name || ' ' || e.tags_json), ?) > 0" : '') +
    ' ORDER BY e.pinned DESC, e.created_at DESC, e.id DESC LIMIT ? OFFSET ?')
    .bind(owner, Date.now(), ...(query ? [query] : []), SIZE + 1, (page - 1) * SIZE).all<Box>();
  const visible = results.slice(0, SIZE);
  const rows: Row[] = visible.map(box => [[label(box.address), ['box', box.id]]]);
  pagination(rows, page, results.length, next => command === 'find' ? [command, a, next] : [command, next]);
  return { text: visible.length ? '📂 第 ' + page + ' 页\n' + visible.map(box => code(box.address) + '\n' +
    (box.pinned ? '↑ 置顶 · ' : '') + (box.favorite ? '★ 收藏 · ' : '') + box.unread + ' 未读 · ' + PUBLIC_BOX_TIME(box.expiresAt)).join('\n') : '此页暂无邮箱。', rows };
}
