import { useEffect, useState } from 'preact/hooks';
import { api, errorText, segment } from './api';
import { Modal } from './ui';

interface Item { id: string; subject: string; email: string; from: string | null; remainingDays: number }
interface Page { messages: Item[]; nextCursor: string | null }

export function Trash({ close, changed }: { close: () => void; changed: () => Promise<void> }) {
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
