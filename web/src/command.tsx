import { useState } from 'preact/hooks';
import { Modal } from './ui';

export function Command({ create, theme, toggleTheme, open, signOut, username, close }: {
  create: (count: number) => void; theme: string; toggleTheme: () => void;
  open: (panel: 'assets' | 'settings' | 'trash' | 'shortcuts') => void; signOut: () => void; username: string; close: () => void;
}) {
  const [query, setQuery] = useState('');
  const [index, setIndex] = useState(0);
  const commands = [
    { label: '速建邮箱', hint: '1 箱', run: () => create(1) },
    { label: '批量建 10 箱', hint: '10 箱', run: () => create(10) },
    { label: '切换深浅色', hint: theme === 'dark' ? '素宣白' : '玄曜墨', run: () => { toggleTheme(); close(); } },
    { label: '打开资产表', hint: '邮箱管理', run: () => open('assets') },
    { label: '设置与安全盾', hint: '密钥 / Webhook', run: () => open('settings') },
    { label: '打开回收站', hint: '已删除邮件', run: () => open('trash') },
    { label: '快捷键帮助', hint: '?', run: () => open('shortcuts') },
    { label: '退出登录', hint: username, run: signOut },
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
      <input type="search" value={query} autoFocus aria-label="搜索指令" placeholder="输入指令…" onInput={event => { setQuery(event.currentTarget.value); setIndex(0); }}/>
      {matches.map((command, row) => <button type="button" key={command.label} class={row === index ? 'chosen' : ''} onMouseEnter={() => setIndex(row)} onClick={command.run}>{command.label}<small>{command.hint}</small></button>)}
      {!matches.length && <p class="empty">未找到指令。</p>}
    </div>
  </Modal>;
}
