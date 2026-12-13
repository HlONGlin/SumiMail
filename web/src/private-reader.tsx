import { useEffect, useState } from 'preact/hooks';
import { api, errorText, mailPath, segment, type FeedMessage, type MailDetail } from './api';
import { Reader } from './reader';
import { lazyPanel } from './lazy';

const ShareResult = lazyPanel(() => import('./share-tools').then(module => module.ShareResult));
const ReaderFilters = lazyPanel(() => import('./reader-filters').then(module => module.ReaderFilters));

export function PrivateReader({ selection, update, deleted, remove, locked, previous, next, fullscreen, toggleFullscreen, changed }: {
  selection: FeedMessage; update: (isRead: boolean) => Promise<void>; deleted: () => void; remove: () => void; locked: boolean;
  previous?: () => void; next?: () => void; fullscreen: boolean; toggleFullscreen: () => void;
  changed: () => Promise<void>;
}) {
  const [message, setMessage] = useState<MailDetail>();
  const [error, setError] = useState('');
  const [pending, setPending] = useState(false);
  const [share, setShare] = useState<{ url: string; copied: boolean }>();
  const [reload, setReload] = useState(0);
  const [filters, setFilters] = useState(false);
  const { emailId, id } = selection;
  useEffect(() => {
    const request = new AbortController();
    void api<{ message: MailDetail }>(mailPath(emailId, id) + '?view=reader', 'GET', undefined, request.signal).then(result => setMessage(result.message)).catch(failure => {
      if (!request.signal.aborted) setError(errorText(failure));
    });
    return () => request.abort();
  }, [emailId, id, reload]);
  async function change(run: () => Promise<void>) {
    setPending(true); setError('');
    try { await run(); } catch (failure) { setError(errorText(failure)); }
    finally { setPending(false); }
  }
  function shareLink(inboxShare: boolean) {
    void change(async () => {
      const { createShare } = await import('./share-tools');
      setShare(await createShare(emailId, inboxShare ? undefined : id));
    });
  }
  return <>
    <div class="reader-tools">
      <button type="button" disabled={!previous} onClick={previous}>上一封</button>
      <button type="button" disabled={!next} onClick={next}>下一封</button>
      <button type="button" onClick={toggleFullscreen}>{fullscreen ? '退出全屏' : '全屏阅读'}</button>
      <button type="button" class="quiet" disabled={pending || !message} onClick={() => void change(async () => {
        const path = '/v2/emails/' + segment(emailId) + '/messages/' + segment(id) + '/read';
        const isRead = !selection.isRead;
        await api(path, 'PATCH', { isRead }); await update(isRead);
      })}>{selection.isRead ? '标为未读' : '标为已读'}</button>
      <button type="button" disabled={pending || !message} onClick={() => shareLink(false)}>分享邮件</button>
      <button type="button" disabled={pending || !message} onClick={() => shareLink(true)}>分享邮箱</button>
      <button type="button" class="danger" disabled={locked || pending || !message} onClick={deleted}>移入回收站</button>
      <button type="button" class="danger" disabled={locked || pending} onClick={remove}>删除邮箱</button>
      <button type="button" aria-expanded={filters} disabled={!message?.from_address} onClick={() => setFilters(!filters)}>反垃圾</button>
      {filters && message?.from_address && <ReaderFilters from={message.from_address} changed={changed}/>}
    </div>
    {share && <ShareResult {...share}/>}
    {error && <div class="notice error" role="alert">{error}{!message && <button type="button" onClick={() => { setError(''); setReload(value => value + 1); }}>重试</button>}</div>}
    {message ? <Reader message={message} summary={selection} downloadBase={'/api/v2/emails/' + segment(emailId) + '/messages/' + segment(id)}/> : !error && <p class="empty">正在加载邮件…</p>}
  </>;
}
