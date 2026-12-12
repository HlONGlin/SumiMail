import { useEffect, useMemo, useRef, useState } from 'preact/hooks';
import { addressDomain, api, errorText, mailPath, segment, type Account, type FeedMessage, type Mailbox, type MailDetail } from './api';
import { useHistory } from './history';
import { useInbox } from './inbox';
import { Assets, CreateBoxes, Drawer, ExpiryOptions, inGroup, matchesBox } from './mailboxes';
import { Reader } from './reader';
import { Settings } from './settings';
import { Brand, Copy, copyText, formatTime, Modal, ThemeButton } from './ui';

type Overlay = 'assets' | 'command' | 'create' | 'settings' | null;

export function Workspace({ account, theme, toggleTheme, expired, reloadSession }: {
  account: Account; theme: string; toggleTheme: () => void; expired: () => void; reloadSession: () => Promise<void>;
}) {
  const canUseMail = account.user.roles.some(role => ['emperor', 'duke', 'knight'].includes(role.name));
  const inbox = useInbox(account.realtimeMode, expired, canUseMail);
  const [drawer, setDrawer] = useState(false);
  const [group, setGroup] = useState('');
  const [boxId, setBoxId] = useState('');
  const [unread, setUnread] = useState(false);
  const [serverQuery, setServerQuery] = useState('');
  const [query, setQuery] = useState('');
  const [activeId, setActiveId] = useState('');
  const [mobileReader, setMobileReader] = useState(false);
  const [overlay, setOverlay] = useState<Overlay>(null);
  const [createCount, setCreateCount] = useState(1);
  const [returnToAssets, setReturnToAssets] = useState(false);
  const [selected, setSelected] = useState(new Set<string>());
  const [notice, setNotice] = useState('');
  const [problem, setProblem] = useState('');
  const [busy, setBusy] = useState(false);
  const search = useRef<HTMLInputElement>(null);
  const keyword = query.trim().toLowerCase();
  const configuredDomains = useMemo(() => [...new Set(account.emailDomains.split(',').map(domain => domain.trim()).filter(Boolean))], [account.emailDomains]);
  const counts = useMemo(() => {
    const result = new Map(configuredDomains.map(domain => [domain, 0]));
    for (const box of inbox.boxes) {
      const domain = addressDomain(box.address);
      result.set(domain, (result.get(domain) ?? 0) + 1);
    }
    return result;
  }, [configuredDomains, inbox.boxes]);
  const boxIndex = useMemo(() => new Map(inbox.boxes.map(box => [box.id, box])), [inbox.boxes]);
  const currentBox = boxIndex.get(boxId);
  const matchingBoxes = useMemo(() => inbox.boxes.filter(box => inGroup(box, group) && matchesBox(box, keyword)), [inbox.boxes, group, keyword]);
  const historyPath = serverQuery ? '/v2/search?q=' + segment(serverQuery) : currentBox ? '/emails/' + segment(currentBox.id) + '?view=feed' : '';
  const history = useHistory(historyPath, inbox.cycle, inbox.forcedCycle, !!serverQuery);
  const displayed = historyPath ? history : inbox;
  const messages = useMemo(() => (displayed.feed?.messages ?? []).filter(message => {
    if (unread && message.isRead) return false;
    if (serverQuery) return true;
    if (currentBox && message.emailId !== currentBox.id) return false;
    if (group === 'permanent' && !boxIndex.get(message.emailId)?.isPermanent) return false;
    if (group && group !== 'permanent' && addressDomain(message.email) !== group) return false;
    return !keyword || [message.email, message.from, message.subject, message.otp].join(' ').toLowerCase().includes(keyword);
  }), [displayed.feed, group, boxIndex, keyword, currentBox, unread, serverQuery]);
  const active = messages.find(message => message.id === activeId) ?? messages[0];
  const permanentCount = inbox.boxes.filter(box => box.isPermanent).length;
  const checked = new Set([...selected].filter(id => boxIndex.has(id) && !boxIndex.get(id)?.isPermanent));

  useEffect(() => {
    function shortcuts(event: KeyboardEvent) {
      if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === 'k') {
        event.preventDefault();
        setOverlay(value => value === 'command' ? null : 'command');
      } else if (event.key === '/' && !event.metaKey && !event.ctrlKey && !event.altKey &&
          !document.querySelector('dialog:modal') && !(event.target as Element | null)?.closest('input, textarea, select, [contenteditable]')) {
        event.preventDefault();
        search.current?.focus();
      }
    }
    document.addEventListener('keydown', shortcuts);
    return () => document.removeEventListener('keydown', shortcuts);
  }, []);

  function pickGroup(next: string) { setServerQuery(''); setGroup(next); setBoxId(''); setActiveId(''); setMobileReader(false); }
  function pickBox(id: string) {
    setServerQuery('');
    setBoxId(value => value === id ? '' : id);
    setActiveId(''); setMobileReader(false); setQuery('');
    if (matchMedia('(max-width: 700px)').matches) setDrawer(false);
  }
  function selectMany(ids: string[], add: boolean) {
    setSelected(previous => {
      const next = new Set(previous);
      for (const id of ids) {
        if (add && boxIndex.has(id) && !boxIndex.get(id)?.isPermanent) next.add(id);
        if (!add) next.delete(id);
      }
      return next;
    });
  }
  const toggle = (id: string) => selectMany([id], !checked.has(id));
  function create(count = 1, fromAssets = false) { setCreateCount(count); setReturnToAssets(fromAssets); setOverlay('create'); }
  async function action(run: () => Promise<void>) {
    setBusy(true); setProblem(''); setNotice('');
    try { await run(); }
    catch (failure) { setProblem(errorText(failure)); }
    finally { setBusy(false); }
  }
  async function removeMany() {
    const ids = [...checked];
    if (busy || !ids.length || !window.confirm('删除选中的 ' + ids.length + ' 个临时邮箱及其中的邮件？')) return;
    await action(async () => {
      let removed = 0;
      try {
        for (let offset = 0; offset < ids.length; offset += 50) {
          const result = await api<{ deletedIds: string[] }>('/v2/emails/batch-delete', 'POST', { ids: ids.slice(offset, offset + 50) });
          removed += result.deletedIds.length;
          inbox.removeFromView(result.deletedIds);
          selectMany(result.deletedIds, false);
        }
      } finally { await inbox.refresh(true); setNotice('已删除 ' + removed + ' 个临时邮箱。'); }
    });
  }
  function removeOne(id: string, address: string) {
    const warning = boxIndex.get(id)?.isPermanent ? '此邮箱受永久保护。仍要删除 ' : '删除 ';
    if (busy || !window.confirm(warning + address + ' 及其中的邮件？')) return;
    void action(async () => {
      await api('/emails/' + segment(id), 'DELETE');
      inbox.removeFromView([id]); selectMany([id], false);
      if (boxId === id) setBoxId('');
      setMobileReader(false); setNotice('邮箱已删除。');
      await inbox.refresh(true);
    });
  }
  function signOut() {
    setOverlay(null);
    void action(async () => { await api('/auth/logout', 'POST'); expired(); });
  }
  const groups = [['', '全部', inbox.boxes.length], ['permanent', '▣ 永久', permanentCount], ...Array.from(counts, ([domain, count]) => [domain, domain, count])] as [string, string, number][];
  const showReader = mobileReader && !!active;
  const info = problem || history.error || inbox.error || notice;

  if (!canUseMail) return <div class="workspace"><header class="simple-top"><Brand/><div class="inline">
    <button type="button" onClick={() => setOverlay('settings')}>设置与管理中心</button><ThemeButton theme={theme} toggle={toggleTheme}/></div></header>
    {account.siteNotice && <div class="site-notice">{account.siteNotice}</div>}
    <main class="empty">当前角色尚无收件权限。{account.adminContact && <p>联系管理员 · {account.adminContact}</p>}</main>
    {overlay === 'settings' && <Settings account={account} close={() => setOverlay(null)} configChanged={reloadSession} signOut={signOut}/>}
  </div>;

  return <div class="workspace">
    <header class="topbar">
      <Brand/>
      <button class="drawer-toggle" type="button" aria-expanded={drawer} aria-controls="mailboxes" onClick={() => setDrawer(open => !open)}>☰ 邮箱库 <span class="count">{inbox.boxes.length}</span></button>
      <div class="global-search" role="search"><span aria-hidden="true">⌕</span>
        <input ref={search} type="search" aria-label="搜索邮箱、发件人或验证码" maxLength={120} placeholder={'瞬搜 ' + inbox.boxes.length + ' 个邮箱、发件人或验证码…'} value={query} onInput={event => { setQuery(event.currentTarget.value); setServerQuery(''); }}/>
        {keyword && <button type="button" onClick={() => { setServerQuery(query.trim()); setBoxId(''); setGroup(''); setActiveId(''); }}>全库搜索</button>}
        <button type="button" class="kbd" aria-label="打开指令面板" onClick={() => setOverlay('command')}>⌘K</button>
      </div>
      <nav aria-label="工作台操作"><button type="button" onClick={() => setOverlay('assets')}>资产表</button>
        <button type="button" onClick={() => setOverlay('settings')}>设置/密钥</button><ThemeButton theme={theme} toggle={toggleTheme}/>
        <button type="button" class="primary" onClick={() => create()}>+ 速建</button></nav>
    </header>
    {account.siteNotice && <div class="site-notice">{account.siteNotice}</div>}
    <div class="filterbar">
      <div class="pills" role="group" aria-label="按域名筛选">{groups.map(([id, label, count]) => <button type="button" key={id} aria-pressed={group === id} onClick={() => pickGroup(id)}>{label} <span>{count}</span></button>)}
        <button type="button" aria-pressed={unread} onClick={() => setUnread(!unread)}>仅未读</button>
        <button type="button" disabled={busy} onClick={() => void action(async () => {
          const { changed } = await api<{ changed: number }>('/v2/feed/mark-all-read', 'POST');
          await inbox.refresh(true); setNotice('已将 ' + changed + ' 封邮件标为已读。');
        })}>全部标已读</button></div>
      <span class="sync" role="status"><i/>{inbox.status}</span>
    </div>
    {info && <div class={'notice ' + (problem || history.error || inbox.error ? 'error' : '')} role={problem || history.error || inbox.error ? 'alert' : 'status'}>{info}
      {(problem || notice) && <button type="button" aria-label="清除提示" onClick={() => { setProblem(''); setNotice(''); }}>×</button>}
      {inbox.error && <button type="button" onClick={() => void inbox.refresh(true)}>重试</button>}
    </div>}
    <main class={'stage' + (drawer ? ' drawer-open' : '') + (showReader ? ' reading' : '')}>
      {drawer && <Drawer boxes={matchingBoxes} active={currentBox?.id ?? ''} select={pickBox} selected={checked} toggle={toggle} create={() => create()} remove={() => void removeMany()}/>}
      <section class="feed" aria-label="收件瀑布">
        <header class="pane-label"><h2>{serverQuery ? '全库搜索结果' : '收件瀑布'}</h2><span>{displayed.feed ? (serverQuery || (!keyword && !group && !unread) ? displayed.feed.total : messages.length) + ' 封' : '同步中'}</span></header>
        {currentBox && <BoxScope key={currentBox.id} box={currentBox} changed={() => inbox.refresh(true)} clear={() => pickBox(currentBox.id)}
          remove={() => removeOne(currentBox.id, currentBox.address)} busy={busy}/>}
        {!drawer && keyword && matchingBoxes.length > 0 && <div class="box-results" aria-label="匹配邮箱">{matchingBoxes.map(box => <button key={box.id} type="button" onClick={() => pickBox(box.id)}>{box.address}</button>)}</div>}
        <div class="feed-scroll">
          {messages.map(message => <div key={message.id} class={'mail-row' + (message.id === active?.id ? ' chosen' : '') + (!message.isRead ? ' unread' : '')}>
            <button type="button" class="mail-select" aria-pressed={message.id === active?.id} onClick={() => { setActiveId(message.id); setMobileReader(true); }}>
              <span class="mail-meta"><span class="recipient">{message.email}</span><time dateTime={new Date(message.receivedAt).toISOString()}>{formatTime(message.receivedAt)}</time></span>
              <strong>{message.subject || '无主题'}</strong><span class="sender">{message.from || '未知发件人'}</span>
            </button>
            {message.otp && <Copy value={message.otp} label={message.otp} className="otp-chip" title="复制验证码"/>}
          </div>)}
          {displayed.feed && !messages.length && <p class="empty">{keyword ? '未找到匹配的邮件。' : '这里暂无邮件。'}</p>}
          {displayed.feed?.nextCursor && <button type="button" class="more" disabled={displayed.loadingMore} onClick={() => void displayed.more()}>{displayed.loadingMore ? '加载中…' : keyword ? '加载更早邮件以继续搜索' : '加载更早邮件'}</button>}
        </div>
      </section>
      <section class="reader" aria-label="邮件阅读器">
        <button type="button" class="back" onClick={() => setMobileReader(false)}>‹ 返回收件瀑布</button>
        {active ? <PrivateReader key={active.id} selection={active} update={async isRead => {
          inbox.setRead(active.id, isRead); await inbox.refresh(true);
        }} deleted={async () => { setActiveId(''); await inbox.refresh(true); setNotice('邮件已删除。'); }} remove={() => removeOne(active.emailId, active.email)} locked={busy}/> : <p class="empty reader-empty">选择一封邮件查看正文。</p>}
      </section>
    </main>
    {overlay === 'assets' && <Assets boxes={inbox.boxes} selected={checked} toggle={toggle} selectMany={selectMany} busy={busy} notice={notice} problem={problem}
      create={() => create(10, true)} remove={() => void removeMany()} close={() => setOverlay(null)}/>}
    {overlay === 'create' && <CreateBoxes domains={group && configuredDomains.includes(group) ? [group, ...configuredDomains.filter(domain => domain !== group)] : configuredDomains}
      initial={createCount} defaultExpiry={account.defaultExpiry} quota={inbox.boxes.length + ' 个在用邮箱' + (account.user.roles.some(role => role.name === 'emperor') ? '' : ' · 配额 ' + account.maxEmails)}
      close={() => setOverlay(returnToAssets ? 'assets' : null)} created={() => inbox.refresh(true)}/>}
    {overlay === 'settings' && <Settings account={account} close={() => setOverlay(null)} configChanged={reloadSession} signOut={signOut}/>}
    {overlay === 'command' && <Command close={() => setOverlay(null)} commands={[
      { label: '速建邮箱', hint: '1 箱', run: () => create() },
      { label: '批量建 10 箱', hint: '10 箱', run: () => create(10) },
      { label: '切换深浅色', hint: theme === 'dark' ? '素宣白' : '玄曜墨', run: () => { toggleTheme(); setOverlay(null); } },
      { label: '打开资产表', hint: '邮箱管理', run: () => setOverlay('assets') },
      { label: '设置与安全盾', hint: '密钥 / Webhook', run: () => setOverlay('settings') },
      { label: '退出登录', hint: account.user.username, run: signOut },
    ]}/>}
  </div>;
}

async function createShare(emailId: string, messageId?: string) {
  const messagePath = messageId ? '/messages/' + segment(messageId) : '';
  const { token } = await api<{ token: string }>('/emails/' + segment(emailId) + messagePath + '/share', 'POST', { expiresIn: 86_400_000 });
  const url = new URL('/shared/' + (messageId ? 'message/' : '') + segment(token), location.origin).href;
  return { url, copied: await copyText(url).then(() => true, () => false) };
}

function ShareResult({ url, copied }: Awaited<ReturnType<typeof createShare>>) {
  return <div class="share-result"><a href={url} target="_blank" rel="noopener noreferrer">{url}</a>
    <Copy value={url} label={copied ? '✓ 已复制 · 1 天有效' : '复制链接 · 1 天有效'}/></div>;
}

function BoxScope({ box, clear, remove, busy, changed }: {
  box: Mailbox; clear: () => void; remove: () => void; busy: boolean; changed: () => Promise<void>;
}) {
  const [share, setShare] = useState<Awaited<ReturnType<typeof createShare>>>();
  const [error, setError] = useState('');
  const [pending, setPending] = useState(false);
  const [edit, setEdit] = useState(false);
  const { id, address } = box;
  return <>
    <div class="scope"><button type="button" class="quiet" onClick={clear} title="取消邮箱筛选">{address} ×</button>
      <button type="button" disabled={pending} onClick={async () => {
        setPending(true); setError('');
        try { setShare(await createShare(id)); }
        catch (failure) { setError(errorText(failure)); }
        finally { setPending(false); }
      }}>分享邮箱</button>
      <button type="button" onClick={() => setEdit(!edit)}>备注与有效期</button>
      <button type="button" class="danger" disabled={busy} onClick={remove}>删除邮箱</button></div>
    {box.note && <p class="box-scope-note">{box.note}</p>}
    {edit && <form class="scope-edit stack" onSubmit={async event => {
      event.preventDefault(); const fields = new FormData(event.currentTarget); const expiry = fields.get('expiry');
      setPending(true); setError('');
      try { await api('/v2/emails/' + segment(id), 'PATCH', { note: fields.get('note'), ...(expiry ? { expiryTime: Number(expiry) } : {}) }); await changed(); setEdit(false); }
      catch (failure) { setError(errorText(failure)); } finally { setPending(false); }
    }}><label>用途备注<input name="note" defaultValue={box.note ?? ''} maxLength={300}/></label>
      {!box.isPermanent && <label>延长有效期<select name="expiry" aria-label="延长有效期"><option value="">保留有效期</option><ExpiryOptions/></select></label>}
      <button type="submit" disabled={pending}>保存邮箱</button></form>}
    {share && <ShareResult {...share}/>}
    {error && <p class="notice error" role="alert">{error}</p>}
  </>;
}

function PrivateReader({ selection, update, deleted, remove, locked }: {
  selection: FeedMessage; update: (isRead: boolean) => Promise<void>; deleted: () => Promise<void>; remove: () => void; locked: boolean;
}) {
  const [message, setMessage] = useState<MailDetail>();
  const [error, setError] = useState('');
  const [pending, setPending] = useState(false);
  const [share, setShare] = useState<Awaited<ReturnType<typeof createShare>>>();
  const [reload, setReload] = useState(0);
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
    void change(async () => setShare(await createShare(emailId, inboxShare ? undefined : id)));
  }
  return <>
    <div class="reader-tools">
      <button type="button" class="quiet" disabled={pending || !message} onClick={() => void change(async () => {
        const path = '/v2/emails/' + segment(emailId) + '/messages/' + segment(id) + '/read';
        const isRead = !selection.isRead;
        await api(path, 'PATCH', { isRead }); await update(isRead);
      })}>{selection.isRead ? '标为未读' : '标为已读'}</button>
      <button type="button" disabled={pending || !message} onClick={() => shareLink(false)}>分享邮件</button>
      <button type="button" disabled={pending || !message} onClick={() => shareLink(true)}>分享邮箱</button>
      <button type="button" class="danger" disabled={locked || pending || !message} onClick={() => {
        if (window.confirm('删除此邮件？')) void change(async () => { await api(mailPath(emailId, id), 'DELETE'); await deleted(); });
      }}>删除此邮件</button><button type="button" class="danger" disabled={locked || pending} onClick={remove}>删除邮箱</button>
    </div>
    {share && <ShareResult {...share}/>}
    {error && <div class="notice error" role="alert">{error}{!message && <button type="button" onClick={() => { setError(''); setReload(value => value + 1); }}>重试</button>}</div>}
    {message ? <Reader message={message} summary={selection}/> : !error && <p class="empty">正在加载邮件…</p>}
  </>;
}

function Command({ commands, close }: { commands: { label: string; hint: string; run: () => void }[]; close: () => void }) {
  const [unread, setUnread] = useState(false);
  const [serverQuery, setServerQuery] = useState('');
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
