import { useEffect, useState } from 'preact/hooks';
import { api, ApiError, errorText, segment, type MailDetail, type SharedFeed } from './api';
import { Reader } from './reader';
import { Brand, formatTime, ThemeButton } from './ui';

export function Shared({ token, messageLink, theme, toggleTheme }: {
  token: string; messageLink: boolean; theme: string; toggleTheme: () => void;
}) {
  const [address, setAddress] = useState('');
  const [feed, setFeed] = useState<SharedFeed>();
  const [id, setId] = useState('');
  const [message, setMessage] = useState<MailDetail>();
  const [issue, setIssue] = useState('');
  const [busy, setBusy] = useState(false);
  const [awakeUntil, setAwakeUntil] = useState<number>();
  const [now, setNow] = useState(Date.now());
  useEffect(() => {
    if (!awakeUntil || awakeUntil <= now) return;
    const timer = window.setTimeout(() => setNow(Date.now()), Math.max(0, awakeUntil - Date.now()) + 50);
    return () => clearTimeout(timer);
  }, [awakeUntil, now]);

  async function wake() {
    setBusy(true); setIssue('');
    try {
      const result = await api<{ awakeUntil: number }>(base + '/wake', 'POST', {});
      setNow(Date.now()); setAwakeUntil(result.awakeUntil);
    } catch (failure) { setIssue(errorText(failure)); }
    finally { setBusy(false); }
  }
  const base = '/shared/' + segment(token);

  useEffect(() => {
    const request = new AbortController();
    async function load() {
      if (!messageLink) {
        const result = await api<{ awakeUntil?: number; email: { address: string } }>(base, 'GET', undefined, request.signal).catch(failure => {
          if (failure instanceof ApiError && failure.status === 404) return null;
          throw failure;
        });
        if (result) {
          const list = await api<SharedFeed>(base + '/messages', 'GET', undefined, request.signal);
          setAwakeUntil(result.awakeUntil); setNow(Date.now());
          setAddress(result.email.address); setFeed(list); setId(list.messages[0]?.id ?? '');
          return;
        }
      }
      const { message: shared } = await api<{ message: MailDetail }>('/shared/message/' + segment(token) + '?view=reader', 'GET', undefined, request.signal);
      setMessage(shared);
    }
    void load().catch(failure => { if (!request.signal.aborted) setIssue(errorText(failure)); });
    return () => request.abort();
  }, [base, messageLink, token]);

  useEffect(() => {
    if (!id) return;
    const request = new AbortController();
    setMessage(undefined); setIssue('');
    void api<{ message: MailDetail }>(base + '/messages/' + segment(id) + '?view=reader', 'GET', undefined, request.signal).then(result => {
      if (!request.signal.aborted) setMessage(result.message);
    }).catch(failure => { if (!request.signal.aborted) setIssue(errorText(failure)); });
    return () => request.abort();
  }, [base, id]);

  async function more() {
    if (!feed?.nextCursor || busy) return;
    setBusy(true); setIssue('');
    try {
      const next = await api<SharedFeed>(base + '/messages?cursor=' + segment(feed.nextCursor));
      setFeed({ ...next, messages: [...feed.messages, ...next.messages] });
    } catch (failure) { setIssue(errorText(failure)); }
    finally { setBusy(false); }
  }

  return <div class="shared-page">
    <header class="simple-top"><Brand/><ThemeButton theme={theme} toggle={toggleTheme}/></header>
    <main class="shared-main">
      <header class="shared-head"><h1>{address || '邮件分享'}</h1><span>私密链接 · 只读</span></header>
      {awakeUntil != null && <div class="shared-head" aria-live="polite">
        {awakeUntil > now ? <strong>☀ 收信中 · {new Date(awakeUntil).toLocaleString()} 休眠</strong> : <>
          <strong>☾ 邮箱已休眠 · 历史邮件仍可查看，暂停接收新邮件</strong>
          <button type="button" disabled={busy} onClick={() => void wake()}>唤醒邮箱，开放 7 天</button>
        </>}
        <button type="button" onClick={() => location.reload()}>刷新收件箱</button>
      </div>}
      {issue && <p class="notice error" role="alert">{issue}</p>}
      <div class={'shared-stage' + (feed ? ' has-feed' : '')}>
        {feed && <section class="feed" aria-label="分享邮箱的邮件">
          <header class="pane-label"><h2>邮件</h2><span>{feed.total} 封</span></header>
          {feed.messages.map(row => <div key={row.id} class={'mail-row' + (row.id === id ? ' chosen' : '')}>
            <button class="mail-select" type="button" aria-pressed={row.id === id} onClick={() => setId(row.id)}>
              <span class="mail-meta"><span class="recipient">{row.from_address || '未知发件人'}</span><time>{formatTime(row.received_at)}</time></span>
              <strong>{row.subject || '无主题'}</strong>
            </button></div>)}
          {feed.nextCursor && <button type="button" class="more" disabled={busy} onClick={() => void more()}>加载更早邮件</button>}
        </section>}
        <section class="reader" aria-label="只读邮件正文">{message ? <Reader key={message.id} message={message}/> : !issue && <p class="empty">{feed && !id ? '此邮箱暂无邮件。' : '正在加载分享…'}</p>}</section>
      </div>
    </main>
  </div>;
}
