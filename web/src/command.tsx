import { useState } from 'preact/hooks';
import { Modal } from './ui';

export function Command({ commands, close }: { commands: { label: string; hint: string; run: () => void }[]; close: () => void }) {
  const [query, setQuery] = useState('');
  const [index, setIndex] = useState(0);
  const matches = commands.filter(command => (command.label + ' ' + command.hint).toLowerCase().includes(query.trim().toLowerCase()));
  return <Modal title="快捷指令" size="command" close={close}>
    <div class="commands" onKeyDown={event => {
      if (!matches.length) return;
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
