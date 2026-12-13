import type { Profile } from './api';
import { useEffect, useRef, useState } from 'preact/hooks';
import { Modal } from './ui';

export function Command({ create, theme, toggleTheme, open, signOut, user, close }: {
  create: (count: number) => void; theme: string; toggleTheme: () => void;
  open: (panel: 'assets' | 'batch' | 'settings' | 'trash' | 'shortcuts', page?: string) => void; signOut: () => void; user: Profile; close: () => void;
}) {
  const [query, setQuery] = useState('');
  const [index, setIndex] = useState(0);
  const list = useRef<HTMLDivElement>(null);
  useEffect(() => { list.current?.querySelector('.chosen')?.scrollIntoView({ block: 'nearest' }); }, [index, query]);
  const admin = user.roles.some(role => role.name === 'emperor');
  const settings = (label: string, hint: string) => ({ label, hint, run: () => open('settings', label) });
  const commands = [
    { label: '速建邮箱', hint: '1 箱', run: () => create(1) },
    { label: '批量建 10 箱', hint: '10 箱', run: () => create(10) },
    { label: '切换深浅色', hint: theme === 'dark' ? '素宣白' : '玄曜墨', run: () => { toggleTheme(); close(); } },
    { label: '批量删除邮件', hint: '多选 移入回收站', run: () => open('batch') },
    { label: '打开资产表', hint: '邮箱管理 批量删除邮箱 续期 转永久 复制地址', run: () => open('assets') },
    settings('通知推送', 'Telegram TG Bot / Webhook / 提示音'),
    settings('反垃圾规则', '拉黑 黑名单 白名单'),
    ...(admin || user.roles.some(role => role.name === 'duke') ? [settings('API 密钥', 'Key')] : []),
    settings('账户安全', '设置 / 密码'),
    ...(admin ? [settings('写邮件', '发信 Cloudflare 免费 付费 已发送'), settings('用户管理', '角色'), settings('站点配置', '域名 / 注册'), settings('安全盾', '统计')] : []),
    { label: '打开回收站', hint: '已删除邮件', run: () => open('trash') },
    { label: '快捷键帮助', hint: '?', run: () => open('shortcuts') },
    { label: '退出登录', hint: user.username, run: signOut },
  ];
  const matches = commands.filter(command => (command.label + ' ' + command.hint).toLowerCase().includes(query.trim().toLowerCase()));
  return <Modal title="快捷指令" size="command" close={close}>
    <div class="commands" onKeyDown={event => {
      if (!matches.length || event.isComposing || event.keyCode === 229) return;
      if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
        event.preventDefault();
        setIndex((index + (event.key === 'ArrowDown' ? 1 : matches.length - 1)) % matches.length);
      } else if (event.key === 'Enter' && event.target instanceof HTMLInputElement) {
        event.preventDefault(); matches[index].run();
      }
    }}>
      <input type="search" value={query} autoFocus aria-label="搜索指令" placeholder="搜索功能，如续期、TG、黑名单…" onInput={event => { setQuery(event.currentTarget.value); setIndex(0); }}/>
      <div ref={list} class="command-list">
        {matches.map((command, row) => <button type="button" key={command.label} class={row === index ? 'chosen' : ''} onMouseMove={() => setIndex(row)} onClick={command.run}>{command.label}<small>{command.hint}</small></button>)}
        {!matches.length && <p class="empty">未找到指令。</p>}
      </div>
    </div>
  </Modal>;
}
