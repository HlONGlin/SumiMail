import { HTTPException } from 'hono/http-exception';
import { encodeBase64 } from '../crypto';
import type { Env, Principal } from '../types';
import { PUBLIC_BOX_TIME, botMailbox, boxList, messageList, otpList, type BotContext } from './telegram-mail';
import { clip, code, html, sendTelegram } from './telegram-api';
import { keyboard, mailButtons, type Target } from './telegram-buttons';
import { senderAddress } from './filters';
import { readerMessage, type MessageRow, type ReaderFields } from '../routes/v1-mail';

const commands = {
  start: '打开主控面板', menu: '打开主控面板', help: '查看可用操作',
  new: '新建邮箱', batch: '批量建箱', inbox: '收件列表', unread: '未读邮件',
  otp: '最近验证码', list: '我的邮箱', find: '搜索邮箱', pinned: '置顶邮箱',
  note: '编辑邮箱备注', share: '生成分享链接', trash: '回收站',
  block: '拉黑发件人或域名', blocksub: '拉黑主题关键词', allow: '加入白名单', rules: '反垃圾规则',
  stats: '全站概览', cleanup: '清理过期数据', domains: '可用收信域名', keys: '管理 API 密钥', export: '导出最近邮箱',
};
export const botCommands = Object.entries(commands).map(([command, description]) => ({ command, description }));
const adminCommands = new Set(['stats', 'cleanup', 'domains', 'keys', 'export', 'revoke']);
const destructive: Record<string, string> = {
  'trash-mail': '将这封邮件移入回收站？', 'block-mail': '加入黑名单并将匹配的旧信移入回收站？',
  'delete-box': '删除邮箱及其所有邮件？', 'clear-box': '将该箱的所有收件移入回收站？',
  'empty-trash': '永久清空回收站？', cleanup: '清理过期邮箱、回收站和 R2 队列？', revoke: '吊销此 API 密钥？',
};
const path = encodeURIComponent;
const expiry: Record<string, number> = { '1h': 3_600_000, '1d': 86_400_000, '7d': 604_800_000, '0': 0 };
type Row = Parameters<typeof keyboard>[2][number];
type WebCall = <T>(path: string, method?: string, body?: unknown) => Promise<T>;
export type TelegramSession = { env: Env; principal: Principal; origin: string; bot: string; chat: string; call: WebCall };

export async function runBot(session: TelegramSession, target: Target, confirmed = false) {
  const { env, principal, origin, bot, chat, call } = session;
  const owner = principal.userId;
  const db = env.DB;
  const admin = principal.roles.includes('emperor');
  const ctx: BotContext = { env, owner };
  const reply = async (text: string, rows: Row[] = []) => {
    if (!await sendTelegram(bot, chat, text, await keyboard(env, owner, rows))) throw new Error('Telegram response failed');
  };
  async function replyList(values: string[]) {
    let lines: string[] = [];
    let length = 0;
    for (const value of values) {
      const line = code(value);
      if (length + line.length > 3500) { await reply(lines.join('\n')); lines = []; length = 0; }
      lines.push(line);
      length += line.length + 1;
    }
    if (lines.length) await reply(lines.join('\n'));
  }
  async function domains() {
    const site = await call<{ emailDomains: string }>('/api/config');
    return [...new Set(site.emailDomains.split(',').map(domain => domain.trim().toLowerCase()).filter(Boolean))];
  }
  async function create(count: number, domain?: string, duration?: string, name?: string) {
    const domainName = domain || (await domains())[0];
    if (!Number.isInteger(count) || count < 1 || count > 20 || duration && !Object.hasOwn(expiry, duration)) return reply('数量范围为 1–20，有效期可选 1h、1d、7d 或 0。');
    const entry = { domain: domainName, name, expiryTime: duration ? expiry[duration] : undefined };
    const { emails } = await call<{ emails: { id: string; email: string }[] }>('/api/v2/emails/batch', 'POST', { emails: Array.from({ length: count }, () => entry) });
    if (count > 1) return replyList(emails.map(item => item.email));
    const { id } = emails[0];
    await reply(code(emails[0].email), [
      [['🔄 换一个', ['new', domainName, duration ?? '']], ['📌 转永久', ['permanent', id]]],
      [['🔗 分享', ['share-id', id]], ['🗑 删箱', ['confirm', 'delete-box', id]]],
    ]);
  }
  const [command, a = '', b = '', c = ''] = target;
  try {
    if (adminCommands.has(command) && !admin) return await reply('此操作仅限 emperor 管理员。');
    if (command === 'confirm') {
      if (!Object.hasOwn(destructive, a) || adminCommands.has(a) && !admin) return await reply('此操作未获授权。');
      return await reply(destructive[a], [[['确认', ['execute', ...target.slice(1)]], ['返回主菜单', ['menu']]]]);
    }
    if (Object.hasOwn(destructive, command) && !confirmed) return await runBot(session, ['confirm', ...target]);
    switch (command) {
      case 'start': case 'menu': case 'help': {
        const rows: Row[] = [
          [['⚡ 一键建箱', ['new']], ['🌐 选域建箱', ['pick-domain']]],
          [['📦 批量建×5', ['batch', '5']], ['📬 未读收件', ['unread']]],
          [['🔑 最近验证码', ['otp']], ['📂 我的邮箱', ['list']]],
          [['🗑 回收站', ['trash']], ['🛡 反垃圾', ['rules']]],
        ];
        if (admin) rows.push([['📊 全站概览', ['stats']]]);
        return await reply('<b>SumiMail 墨邮</b>' + (command === 'help' ? '\n' +
          botCommands.filter(item => admin || !adminCommands.has(item.command)).map(item => '/' + item.command + ' · ' + item.description).join('\n') : ''), rows);
      }
      case 'pick-domain': {
        const values = await domains();
        const page = Number(a || 1);
        const start = Math.max(0, (page - 1) * 8);
        const rows: Row[] = values.slice(start, start + 8).map(domain => [[domain, ['pick-expiry', domain]]]);
        if (start) rows.push([['‹ 上一页', ['pick-domain', String(page - 1)]]]);
        if (values.length > start + 8) rows.push([['下一页 ›', ['pick-domain', String(page + 1)]]]);
        return await reply('请选择收件域名。', rows);
      }
      case 'pick-expiry': return await reply('域名 ' + code(a) + ' · 请选择有效期。', [
        [['1 小时', ['new', a, '1h']], ['1 天', ['new', a, '1d']], ['7 天', ['new', a, '7d']], ['永久', ['new', a, '0']]],
      ]);
      case 'new': return await create(1, a, b, c || undefined);
      case 'batch': return await create(Number(a), b, c);
      case 'inbox': case 'unread': case 'box-inbox': {
        const { text, rows } = await messageList(ctx, command, a, b);
        return await reply(text, rows);
      }
      case 'otp': return await reply(await otpList(ctx, a));
      case 'list': case 'find': case 'pinned': {
        const { text, rows } = await boxList(ctx, command, a, b);
        return await reply(text, rows);
      }
      case 'box': {
        const box = await botMailbox(ctx, a, true);
        const id = box.id;
        return await reply(code(box.address) + '\n' + (box.favorite ? '★ 收藏 · ' : '') + (box.pinned ? '↑ 置顶 · ' : '') +
          PUBLIC_BOX_TIME(box.expiresAt) + '\n' + html(box.note), [
          [['📬 查看收件', ['box-inbox', id]], ['延期 24h', ['extend', id]], ['📌 转永久', ['permanent', id]]],
          [[box.favorite ? '取消收藏' : '★ 收藏', ['favorite', id, String(!box.favorite)]], ['🔗 分享', ['share-id', id]]],
          [['清空收件', ['confirm', 'clear-box', id]], ['🗑 删箱', ['confirm', 'delete-box', id]]],
        ]);
      }
      case 'mail': {
        const box = await botMailbox(ctx, a, true);
        const { message: detail } = await call<{ message: ReturnType<typeof readerMessage<MessageRow & ReaderFields>> }>('/api/emails/' + path(box.id) + '/' + path(b) + '?view=reader');
        const body = detail.content || (detail.html ?? '').replace(/<(style|script)\b[^>]*>[\s\S]*?<\/\1\s*>/gi, '').replace(/<[^>]+>/g, ' ');
        const head = code(box.address) + '\n' + html(detail.from_address) + '\n<b>' + html(detail.subject) + '</b>\n' +
          (detail.otp ? '验证码 ' + code(detail.otp) + '\n' : '');
        const offset = Math.max(0, Math.trunc(Number(target[3]) || 0));
        const rows = mailButtons(b, a, detail.verifyLink, env.SITE_ORIGIN || origin, true);
        const nav: Row = [];
        if (offset) nav.push(['‹ 上段', ['mail', a, b, String(Math.max(0, offset - 2300))]]);
        if (body.length > offset + 2300) nav.push(['下段 ›', ['mail', a, b, String(offset + 2300)]]);
        if (nav.length) rows.push(nav);
        return await reply(head + html(body.slice(offset), 2300), rows);
      }
      case 'extend': case 'permanent': case 'favorite': case 'note': {
        const box = await botMailbox(ctx, a, command !== 'note');
        if (command === 'note' && !b) return await reply('用法 /note <邮箱前缀或ID> <备注>');
        const change = command === 'favorite' ? { favorite: b === 'true' } : command === 'note' ? { note: b } : { extendMs: command === 'permanent' ? 0 : 86_400_000 };
        await call('/api/v2/emails/' + path(box.id), 'PATCH', change);
        return await runBot(session, ['box', box.id]);
      }
      case 'share': case 'share-id': {
        const box = await botMailbox(ctx, a, command === 'share-id');
        const { token } = await call<{ token: string }>('/api/emails/' + path(box.id) + '/share', 'POST', { expiresIn: 86_400_000 });
        return await reply('24 小时公开分享链接\n' + code(origin + '/shared/' + path(token)));
      }
      case 'clear-box': case 'delete-box': case 'trash-mail': {
        const box = await botMailbox(ctx, a, true);
        if (command === 'clear-box') {
          const { moved } = await call<{ moved: number }>('/api/v2/emails/' + path(box.id) + '/clear', 'POST');
          return await reply('已移入回收站 ' + moved + ' 封。');
        }
        await call('/api/emails/' + path(box.id) + (command === 'trash-mail' ? '/' + path(b) : ''), 'DELETE');
        return await reply(command === 'trash-mail' ? '已移入回收站。' : '已删除邮箱。', command === 'trash-mail' ? [[['↩ 恢复', ['restore', b]]]] : []);
      }
      case 'trash': {
        const { messages, nextCursor } = await call<{ messages: { id: string; subject: string; deletedAt: number }[]; nextCursor: string | null }>('/api/v2/trash' + (a ? '?cursor=' + path(a) : ''));
        const visible = messages.slice(0, 10);
        const rows: Row[] = visible.map(msg => [[clip('↩ ' + (msg.subject || '无主题'), 46), ['restore', msg.id]]]);
        if (messages.length > 10 || nextCursor) {
          const last = visible.at(-1);
          const cursor = last ? encodeBase64(JSON.stringify({ id: last.id, timestamp: last.deletedAt })) : nextCursor;
          if (cursor) rows.push([['更早 ›', ['trash', cursor]]]);
        }
        if (visible.length) rows.push([['🔥 清空回收站', ['confirm', 'empty-trash']]]);
        return await reply(visible.length ? '🗑 回收站 · 邮件最长保留 7 天。' : '回收站为空。', rows);
      }
      case 'restore': case 'empty-trash': {
        await call('/api/v2/trash' + (command === 'restore' ? '/' + path(a) + '/restore' : ''), command === 'restore' ? 'POST' : 'DELETE');
        return await reply(command === 'restore' ? '邮件已恢复。' : '回收站已清空。');
      }
      case 'block-mail': case 'block': case 'blocksub': case 'allow': {
        let pattern = a;
        let matchType = command === 'blocksub' ? 'subject' : a.startsWith('@') ? 'domain' : 'sender';
        if (command === 'block-mail') {
          const box = await botMailbox(ctx, b, true);
          const { message } = await call<{ message: MessageRow }>('/api/emails/' + path(box.id) + '/' + path(c));
          const from = senderAddress(message.from_address ?? '');
          matchType = a;
          pattern = a === 'domain' ? from.slice(from.lastIndexOf('@') + 1) : from;
        }
        const { moved } = await call<{ moved: number }>('/api/v2/filters', 'POST', {
          action: command === 'allow' ? 'allow' : 'block', matchType, pattern, trashExisting: command === 'block-mail',
        });
        return await reply('规则已添加 ' + code(pattern) + (moved ? ' · 已移入回收站 ' + moved + ' 封。' : '。'));
      }
      case 'rules': {
        const { rules } = await call<{ rules: { id: string; action: string; pattern: string; hitCount: number }[] }>('/api/v2/filters');
        const start = Number(a || 0);
        const visible = rules.slice(start, start + 8);
        const rows: Row[] = visible.map(rule => [[clip('删除 ' + rule.pattern, 42), ['rule-delete', rule.id]]]);
        if (start > 0) rows.push([['‹ 上一页', ['rules', String(start - 8)]]]);
        if (rules.length > start + 8) rows.push([['下一页 ›', ['rules', String(start + 8)]]]);
        return await reply(visible.map(rule => (rule.action === 'allow' ? '允许 ' : '拦截 ') + code(rule.pattern) + ' · ' + rule.hitCount + ' 次').join('\n') ||
          '暂无规则。使用 /block、/blocksub 或 /allow 添加规则。', rows);
      }
      case 'rule-delete':
        await call('/api/v2/filters/' + path(a), 'DELETE');
        return await runBot(session, ['rules']);
      case 'stats': {
        const overview = await call<{ users: number; activeMailboxes: number; permanentMailboxes: number; receivedMessages: number; spamBlocked: number; blocked: number; rateLimited: Record<string, number> }>('/api/v2/admin/overview');
        return await reply('用户 ' + overview.users + ' · 活跃箱 ' + overview.activeMailboxes + ' · 永久箱 ' + overview.permanentMailboxes +
          '\n收信 ' + overview.receivedMessages + ' · 垃圾拦截 ' + overview.spamBlocked + '\n当前实例路径拦截 ' + overview.blocked +
          ' · 限流 ' + Object.values(overview.rateLimited).reduce((sum, count) => sum + count, 0));
      }
      case 'cleanup': {
        const done = await call<{ expiredMailboxes: number; trashMessages: number; assetObjects: number }>('/api/v2/admin/cleanup?details=1', 'POST');
        return await reply('已清理 ' + done.expiredMailboxes + ' 个邮箱、' + done.trashMessages + ' 封回收站邮件，处理 ' + done.assetObjects + ' 个 R2 对象键。');
      }
      case 'domains': {
        return await replyList(await domains());
      }
      case 'keys': {
        const { apiKeys } = await call<{ apiKeys: { id: string; name: string; enabled: boolean; expiresAt: string | null }[] }>('/api/api-keys');
        const start = Number(a || 0);
        const visible = apiKeys.slice(start, start + 10);
        const rows: Row[] = visible.filter(key => key.enabled).map(key => [[clip('吊销 ' + key.name, 40), ['confirm', 'revoke', key.id]]]);
        if (start) rows.push([['‹ 上一页', ['keys', String(start - 10)]]]);
        if (apiKeys.length > start + 10) rows.push([['下一页 ›', ['keys', String(start + 10)]]]);
        return await reply(visible.map(key => html(key.name, 100) + ' · ' + (key.enabled ? '启用' : '停用') + ' · ' + html(key.expiresAt ?? '永久')).join('\n') || '暂无 API 密钥。', rows);
      }
      case 'revoke':
        await call('/api/api-keys/' + path(a) + '/revoke', 'POST');
        return await reply('密钥已吊销。');
      case 'export': {
        const count = Math.max(1, Math.min(100, Math.trunc(Number(a) || 20)));
        const { results } = await db.prepare('SELECT address FROM email WHERE userId = ? AND expires_at > ? ORDER BY created_at DESC, id DESC LIMIT ?')
          .bind(owner, Date.now(), count).all<{ address: string }>();
        if (!results.length) return await reply('暂无邮箱。');
        return await replyList(results.map(row => row.address));
      }
      case 'expired-action': return await reply('按钮已过期或操作已执行。请用 /menu 重新打开。');
      default: return await reply('请输入 /help 查看可用操作。');
    }
  } catch (error) {
    if (error instanceof HTTPException && error.status < 500) return await reply(html(error.message));
    throw error;
  }
}
