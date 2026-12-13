import { useEffect, useState } from 'preact/hooks';
import { api, errorText, segment, type FeedMessage } from './api';
import { formatTime, Modal } from './ui';

interface Item { id: string; subject: string; email: string; from: string | null; remainingDays: number }
interface Page { messages: Item[]; nextCursor: string | null }

type Props = { close: () => void; changed: () => Promise<void> };

export function Trash({ messages, ...props }: Props & { messages?: FeedMessage[] }) {
  return messages ? <BatchTrash {...props} messages={messages}/> : <TrashList {...props}/>;
}

function TrashList({ close, changed }: Props) {
  const [page, setPage] = useState<Page>();
  const [problem, setProblem] = useState('');
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    const request = new AbortController();
    void api<Page>('/v2/trash', 'GET', undefined, request.signal).then(setPage)
      .catch(error => { if (!request.signal.aborted) setProblem(errorText(error)); });
    return () => request.abort();
  }, []);
  async function act(id?: string, restore = false) {
    setBusy(true); setProblem('');
    try {
      const path = '/v2/trash' + (id ? '/' + segment(id) : '') + (restore ? '/restore' : '');
      await api(path, restore ? 'POST' : 'DELETE');
      setPage(await api<Page>('/v2/trash'));
      if (restore) await changed();
    } catch (error) { setProblem(errorText(error)); }
    finally { setBusy(false); }
  }
  async function more() {
    if (!page?.nextCursor) return;
    setBusy(true); setProblem('');
    try {
      const next = await api<Page>('/v2/trash?cursor=' + segment(page.nextCursor));
      setPage({ ...next, messages: [...page.messages, ...next.messages] });
    } catch (error) { setProblem(errorText(error)); }
    finally { setBusy(false); }
  }
  return <Modal title="回收站" size="wide" close={close}>
    <div class="form-pad">
      <div class="inline between"><p class="muted">邮件保留 7 天。</p><button type="button" class="danger" disabled={busy || !page?.messages.length}
        onClick={() => { if (window.confirm('永久删除回收站内的所有邮件？')) void act(); }}>清空回收站</button></div>
      {problem && <p class="notice error" role="alert">{problem}</p>}
      {!page && !problem && <p role="status">加载中…</p>}
      {page?.messages.map(item => <div class="trash-row inline between" key={item.id}>
        <div><strong>{item.subject || '无主题'}</strong><small class="muted">{item.email} · {item.from || '未知发件人'} · 剩 {item.remainingDays} 天</small></div>
        <div class="inline"><button disabled={busy} type="button" onClick={() => void act(item.id, true)}>恢复</button>
          <button disabled={busy} type="button" class="danger" onClick={() => { if (window.confirm('永久删除此邮件？')) void act(item.id); }}>永久删除</button></div>
      </div>)}
      {page && !page.messages.length && <p class="empty">回收站为空。</p>}
      {page?.nextCursor && <button class="more" disabled={busy} type="button" onClick={() => void more()}>加载更多</button>}
    </div>
  </Modal>;
}

function BatchTrash({ messages, close, changed }: Props & { messages: FeedMessage[] }) {
  // Freeze the displayed scope so incoming mail never joins an existing selection.
  const [rows, setRows] = useState(messages);
  const [selected, setSelected] = useState(new Set<string>());
  const [anchor, setAnchor] = useState(-1);
  const [busy, setBusy] = useState(false);
  const [progress, setProgress] = useState('');
  const [problem, setProblem] = useState('');
  const all = rows.length > 0 && selected.size === rows.length;
  function toggle(index: number, shift: boolean) {
    const start = shift && anchor >= 0 ? anchor : index;
    const next = new Set(selected);
    const add = !selected.has(rows[index].id);
    for (let i = Math.min(start, index); i <= Math.max(start, index); i++) {
      if (add) next.add(rows[i].id); else next.delete(rows[i].id);
    }
    setSelected(next); setAnchor(index);
  }
  async function move() {
    if (busy || !selected.size || !confirm(`将所选 ${selected.size} 封邮件移入回收站？不会删除邮箱。`)) return;
    setBusy(true); setProblem(''); setAnchor(-1);
    const ids = [...selected];
    let moved = 0;
    try {
      for (let i = 0; i < ids.length; i += 50) {
        const batch = ids.slice(i, i + 50);
        setProgress(`正在处理 ${i + 1}–${i + batch.length} / ${ids.length}`);
        const result = await api<{ moved: number }>('/v2/feed/batch-trash', 'POST', { ids: batch });
        moved += result.moved;
        const done = new Set(batch);
        setRows(previous => previous.filter(row => !done.has(row.id)));
        setSelected(new Set(ids.slice(i + batch.length)));
      }
      setProgress(`已移入回收站 ${moved} 封` + (moved < ids.length ? `，跳过 ${ids.length - moved} 封不可用邮件` : '') + '。');
    } catch (error) {
      setProgress(`已移入回收站 ${moved} 封。`);
      setProblem(errorText(error) + ' 未完成的邮件已保留勾选，可重试。');
    } finally { await changed(); setBusy(false); }
  }
  return <Modal title="批量删除邮件" size="wide" close={() => { if (!busy) close(); }}>
    <div class="batch-toolbar">
      <label class="check"><input type="checkbox" disabled={busy || !rows.length} checked={all}
        ref={el => { if (el) el.indeterminate = !!selected.size && !all; }}
        onChange={() => { setSelected(new Set(all ? [] : rows.map(row => row.id))); setAnchor(-1); }}/>全选已加载 ({rows.length})</label>
      <button type="button" class="danger" disabled={busy || !selected.size} onClick={move}>移入回收站 ({selected.size})</button>
      <small class="muted" role="status">{progress || (rows.length ? '仅包含打开时已加载的筛选结果。支持 Shift 连选，回收站最多保留 7 天。' : '当前没有可选择的邮件。')}</small>
      {problem && <p class="error" role="alert">{problem}</p>}
    </div>
    <div class="batch-list">{rows.map((row, i) => <label key={row.id} class={selected.has(row.id) ? 'chosen' : ''}>
      <input type="checkbox" checked={selected.has(row.id)} disabled={busy} onClick={event => toggle(i, event.shiftKey)}/>
      <span><strong>{row.subject || '无主题'}</strong><small>{row.from || '未知发件人'} → {row.email}</small></span>
      <time>{formatTime(row.receivedAt)}</time>
    </label>)}</div>
  </Modal>;
}
