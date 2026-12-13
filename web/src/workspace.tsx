import { lazyPanel } from './lazy';
import { useEffect, useMemo, useRef, useState } from 'preact/hooks';
import { addressDomain, api, errorText, mailPath, segment, type Account, type FeedMessage } from './api';
import { useHistory } from './history';
import { useInbox } from './inbox';
import { inGroup, matchesBox } from './box-fields';
import { PrivateReader } from './private-reader';
import { shortcutKey } from './shortcut-key';
import { Brand, Copy, copyText, formatTime, ThemeButton } from './ui';

const Assets = lazyPanel(() => import('./assets').then(module => module.Assets));
const Settings = lazyPanel(() => import('./settings').then(module => module.Settings));
const Drawer = lazyPanel(() => import('./mailboxes').then(module => module.Drawer));
const CreateBoxes = lazyPanel(() => import('./mailboxes').then(module => module.CreateBoxes));

const BoxScope = lazyPanel(() => import('./box-scope').then(module => module.BoxScope));
const Command = lazyPanel(() => import('./command').then(module => module.Command));

const Trash = lazyPanel(() => import('./trash').then(module => module.Trash));
const Shortcuts = lazyPanel(() => import('./shortcuts').then(module => module.Shortcuts));
type Overlay = 'assets' | 'command' | 'create' | 'settings' | 'batch' | 'trash' | 'shortcuts' | null;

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
  const settingsPage = useRef('');
  function openSettings() { settingsPage.current = ''; setOverlay('settings'); }
  const [overlay, setOverlay] = useState<Overlay>(null);
  const [createCount, setCreateCount] = useState(1);
  const [returnToAssets, setReturnToAssets] = useState(false);
  const [selected, setSelected] = useState(new Set<string>());
  const [notice, setNotice] = useState('');
  const [undo, setUndo] = useState<string>();
  const [fullscreen, setFullscreen] = useState(false);
  const [problem, setProblem] = useState('');
  const [busy, setBusy] = useState(false);
  const marking = useRef(new Set<string>()).current;
  const search = useRef<HTMLInputElement>(null);
  const reader = useRef<HTMLElement>(null);
  const feedList = useRef<HTMLDivElement>(null);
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
  const matching = useMemo(() => (displayed.feed?.messages ?? []).filter(message => {
    if (serverQuery) return true;
    if (currentBox && message.emailId !== currentBox.id) return false;
    if (group === 'permanent' && !boxIndex.get(message.emailId)?.isPermanent) return false;
    if (group && group !== 'permanent' && addressDomain(message.email) !== group) return false;
    return !keyword || [message.email, message.from, message.subject, message.otp].join(' ').toLowerCase().includes(keyword);
  }), [displayed.feed, group, boxIndex, keyword, currentBox, serverQuery]);
  // Removing a just-read row must not replace its open reader.
  const messages = unread ? matching.filter(message => !message.isRead) : matching;
  const active = matching.find(message => message.id === activeId) ?? messages[0];
  const permanentCount = inbox.boxes.filter(box => box.isPermanent).length;
  const checked = new Set([...selected].filter(id => boxIndex.has(id)));
  const unreadCount = inbox.boxes.reduce((sum, box) => sum + box.unreadCount, 0);
  const activeIndex = active ? messages.indexOf(active) : -1;
  useEffect(() => {
    document.title = (unreadCount ? '(' + unreadCount + ') ' : '') + 'SumiMail 墨邮';
    return () => { document.title = 'SumiMail 墨邮'; };
  }, [unreadCount]);
  useEffect(() => {
    if (!undo) return;
    const timer = setTimeout(() => setUndo(undefined), 10_000);
    return () => clearTimeout(timer);
  }, [undo]);

  function navigate(direction: number) {
    const index = activeIndex + direction;
    if (!messages[index]) return;
    setActiveId(messages[index].id);
    feedList.current?.children[index]?.scrollIntoView({ block: 'nearest' });
  }

  const shortcutActions = useRef<(key: string) => boolean>(() => false);
  shortcutActions.current = key => {
    if (key === 'escape') {
      if (overlay) setOverlay(null);
      else if (fullscreen) setFullscreen(false);
      else if (mobileReader) setMobileReader(false);
      else if (drawer) setDrawer(false);
      else return false;
      return true;
    }
    if (!canUseMail || overlay) return false;
    if (key === 'n') { create(); return true; }
    if (key === '?') { setOverlay('shortcuts'); return true; }
    if (key === 'delete' && active && !busy) { removeMessage(active); return true; }
    if (key === 'v') {
      const address = currentBox?.address ?? active?.email;
      if (!address) return false;
      void copyText(address).then(() => setNotice('已复制收件地址。'), error => setProblem(errorText(error)));
      return true;
    }
    if (key === '/') { search.current?.focus(); return true; }
    if (key === 'r') { void inbox.refresh(true); return true; }
    if (key === 'c') {
      const copy = reader.current?.querySelector<HTMLButtonElement>('.otp-plaque button');
      if (!copy) return false;
      copy.click(); return true;
    }
    if ((key === 'j' || key === 'k') && active) {
      navigate(key === 'j' ? 1 : -1);
      return true;
    }
    return false;
  };
  useEffect(() => {
    function shortcuts(event: KeyboardEvent) {
      const focused = event.target instanceof Element && !!event.target.closest('input, textarea, select, [contenteditable]');
      const key = shortcutKey(event, focused, !!document.querySelector('dialog:modal'));
      if (key === 'command') {
        event.preventDefault();
        setOverlay(value => value === 'batch' ? value : value === 'command' ? null : 'command');
      } else if (key && shortcutActions.current(key)) {
        event.preventDefault();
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
        if (add && boxIndex.has(id)) next.add(id);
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
  function removeMany(targets: string[], only?: 'empty' | 'due', address?: string) {
    if (busy || !targets.length) return;
    void action(async () => {
      const { removeBoxes } = await import('./box-actions');
      await removeBoxes(targets, only, deleted => {
        inbox.removeFromView(deleted);
        selectMany(deleted, false);
        if (deleted.includes(boxId)) setBoxId('');
        setMobileReader(false);
      }, setNotice, inbox.refresh, address, boxIndex.get(targets[0]));
    });
  }
  function removeOne(id: string, address: string) { removeMany([id], undefined, address); }
  function extendMany(ids: string[], extendMs: number) {
    if (busy || !ids.length) return;
    void action(async () => {
      const { extendBoxes } = await import('./box-actions');
      await extendBoxes(ids, extendMs, done => selectMany(done, false), setNotice, inbox.refresh);
    });
  }
  function mark(message: FeedMessage, isRead: boolean) {
    if (message.isRead === isRead || marking.has(message.id)) return;
    marking.add(message.id);
    void api('/v2/emails/' + segment(message.emailId) + '/messages/' + segment(message.id) + '/read', 'PATCH', { isRead }).then(() => {
      inbox.setRead(message.id, isRead);
      history.setRead(message.id, isRead);
      void inbox.refresh();
    }, error => setProblem(errorText(error))).finally(() => marking.delete(message.id));
  }
  function removeMessage(message: FeedMessage) {
    if (busy) return;
    void action(async () => {
      await api(mailPath(message.emailId, message.id), 'DELETE');
      setActiveId(''); setFullscreen(false);
      setUndo(message.id); setNotice('邮件已移入回收站');
      await inbox.refresh(true);
    });
  }
  function restoreMessage(id: string) {
    void action(async () => {
      await api('/v2/trash/' + segment(id) + '/restore', 'POST');
      setUndo(undefined); setNotice('邮件已恢复。');
      await inbox.refresh(true);
    });
  }
  function signOut() {
    setOverlay(null);
    void action(async () => { await api('/auth/logout', 'POST'); expired(); });
  }
  const logout = <button type="button" class="logout" disabled={busy} onClick={signOut}>退出登录</button>;
  const groups = [['', '全部', inbox.boxes.length], ['permanent', '▣ 永久', permanentCount], ...Array.from(counts, ([domain, count]) => [domain, domain, count])] as [string, string, number][];
  const showReader = mobileReader && !!active;
  const info = problem || history.error || inbox.error || notice;

  if (!canUseMail) return <div class="workspace"><header class="simple-top"><Brand/><div class="inline">
    <button type="button" onClick={openSettings}>设置与管理中心</button><ThemeButton theme={theme} toggle={toggleTheme}/>{logout}</div></header>
    {account.siteNotice && <div class="site-notice">{account.siteNotice}</div>}
    <main class="empty">当前角色尚无收件权限。{account.adminContact && <p>联系管理员 · {account.adminContact}</p>}</main>
    {overlay === 'settings' && <Settings initial={settingsPage.current} account={account} close={() => setOverlay(null)} configChanged={reloadSession} signOut={signOut}/>}
  </div>;

  return <div class="workspace">
    <header class="topbar">
      <Brand/>
      <button class="drawer-toggle" type="button" aria-expanded={drawer} aria-controls="mailboxes" onClick={() => setDrawer(open => !open)}>☰ 邮箱库 <span class="count">{inbox.boxes.length}</span></button>
      <div class="global-search" role="search"><span aria-hidden="true">⌕</span>
        <input ref={search} type="search" aria-label="搜索邮箱、发件人或验证码" maxLength={120} placeholder={'瞬搜 ' + inbox.boxes.length + ' 个邮箱、发件人或验证码…'} value={query} onInput={event => { setQuery(event.currentTarget.value); setServerQuery(''); }}/>
        {keyword && <button type="button" onClick={() => { setServerQuery(query.trim()); setBoxId(''); setGroup(''); setActiveId(''); }}>全库搜索</button>}
        <button type="button" class="kbd" aria-label="打开指令面板" onClick={() => setOverlay('command')}>指令 Ctrl/⌘ K</button>
      </div>
      <nav aria-label="工作台操作"><button type="button" onClick={() => setOverlay('assets')}>资产表{checked.size ? ` (${checked.size})` : ''}</button>
        <button type="button" onClick={() => setOverlay('trash')}>回收站</button>
        <button type="button" onClick={openSettings}>设置/密钥</button><ThemeButton theme={theme} toggle={toggleTheme}/>
        <button type="button" class="primary" onClick={() => create()}>+ 速建</button></nav>{logout}
    </header>
    {account.siteNotice && <div class="site-notice">{account.siteNotice}</div>}
    <div class="filterbar">
      <div class="pills" role="group" aria-label="按域名筛选">{groups.map(([id, label, count]) => <button type="button" key={id} aria-pressed={group === id} onClick={() => pickGroup(id)}>{label} <span>{count}</span></button>)}
        <button type="button" aria-pressed={unread} onClick={() => { setActiveId(''); setUnread(!unread); }}>仅未读</button>
        <button type="button" disabled={busy} onClick={() => void action(async () => {
          const { changed } = await api<{ changed: number }>('/v2/feed/mark-all-read', 'POST');
          await inbox.refresh(true); setNotice('已将 ' + changed + ' 封邮件标为已读。');
        })}>全部标已读</button></div>
      <span class="sync" role="status"><i/>{inbox.status}</span>
    </div>
    {info && <div class={'notice ' + (problem || history.error || inbox.error ? 'error' : '')} role={problem || history.error || inbox.error ? 'alert' : 'status'}>{info}
      {undo && <button type="button" disabled={busy} onClick={() => restoreMessage(undo)}>撤销</button>}
      {(problem || notice) && <button type="button" aria-label="清除提示" onClick={() => { setProblem(''); setNotice(''); setUndo(undefined); }}>×</button>}
      {inbox.error && <button type="button" onClick={() => void inbox.refresh(true)}>重试</button>}
    </div>}
    <main class={'stage' + (drawer ? ' drawer-open' : '') + (showReader ? ' reading' : '')}>
      {drawer && <Drawer boxes={matchingBoxes} active={currentBox?.id ?? ''} select={pickBox} selected={checked} toggle={toggle} create={() => create()} remove={removeMany}/>}
      <section class="feed" aria-label="收件瀑布">
        <header class="pane-label"><h2>{serverQuery ? '全库搜索结果' : '收件瀑布'}</h2><span>{displayed.feed ? (serverQuery || (!keyword && !group && !unread) ? displayed.feed.total : messages.length) + ' 封' : '同步中'}</span>
          <button type="button" disabled={!messages.length || busy} onClick={() => setOverlay('batch')}>多选</button></header>
        {currentBox && <BoxScope key={currentBox.id} box={currentBox} changed={() => inbox.refresh(true)} clear={() => pickBox(currentBox.id)}
          replaced={(id, email) => { setBoxId(id); setNotice('新邮箱 ' + email); }}
          remove={() => removeOne(currentBox.id, currentBox.address)} busy={busy}/>}
        {!drawer && keyword && matchingBoxes.length > 0 && <div class="box-results" aria-label="匹配邮箱">{matchingBoxes.map(box => <button key={box.id} type="button" onClick={() => pickBox(box.id)}>{box.address}</button>)}</div>}
        <div class="feed-scroll" ref={feedList}>
          {messages.map(message => <div key={message.id} class={'mail-row' + (message.id === active?.id ? ' chosen' : '') + (!message.isRead ? ' unread' : '')}>
            <button type="button" class="mail-select" aria-pressed={message.id === active?.id} onClick={() => { setActiveId(message.id); setMobileReader(true); mark(message, true); }}>
              <span class="mail-meta"><span class="recipient">{message.email}</span><time dateTime={new Date(message.receivedAt).toISOString()}>{formatTime(message.receivedAt)}</time></span>
              <strong>{message.subject || '无主题'}</strong><span class="sender">{message.from || '未知发件人'}</span>
            </button>
            {message.otp && <Copy value={message.otp} label={message.otp} className="otp-chip" title="复制验证码"/>}
          </div>)}
          {displayed.feed && !messages.length && <p class="empty">{keyword ? '未找到匹配的邮件。' : '这里暂无邮件。'}</p>}
          {displayed.feed?.nextCursor && <button type="button" class="more" disabled={displayed.loadingMore} onClick={() => void displayed.more()}>{displayed.loadingMore ? '加载中…' : keyword ? '加载更早邮件以继续搜索' : '加载更早邮件'}</button>}
        </div>
      </section>
      <section class={'reader' + (fullscreen && active ? ' reader-fullscreen' : '')} ref={reader} aria-label="邮件阅读器">
        <button type="button" class="back" onClick={() => setMobileReader(false)}>‹ 返回收件瀑布</button>
        {active ? <PrivateReader key={active.id} selection={active} update={isRead => mark(active, isRead)} deleted={() => removeMessage(active)} previous={activeIndex > 0 ? () => navigate(-1) : undefined}
          next={activeIndex + 1 < messages.length ? () => navigate(1) : undefined} fullscreen={fullscreen}
          toggleFullscreen={() => setFullscreen(value => !value)} remove={() => removeOne(active.emailId, active.email)}
          changed={() => inbox.refresh(true)} locked={busy}/> : <p class="empty reader-empty">选择一封邮件查看正文。</p>}
      </section>
    </main>
    {overlay === 'assets' && <Assets boxes={inbox.boxes} selected={checked} toggle={toggle} selectMany={selectMany} busy={busy} notice={notice} problem={problem}
      create={() => create(10, true)} remove={removeMany} extend={extendMany} close={() => setOverlay(null)}/>}
    {overlay === 'create' && <CreateBoxes domains={group && configuredDomains.includes(group) ? [group, ...configuredDomains.filter(domain => domain !== group)] : configuredDomains}
      initial={createCount} defaultExpiry={account.defaultExpiry} quota={inbox.boxes.length + ' 个在用邮箱' + (account.user.roles.some(role => role.name === 'emperor') ? '' : ' · 配额 ' + account.maxEmails)}
      close={() => setOverlay(returnToAssets ? 'assets' : null)} created={() => inbox.refresh(true)}/>}
    {overlay === 'settings' && <Settings initial={settingsPage.current} account={account} close={() => setOverlay(null)} configChanged={reloadSession} signOut={signOut}/>}
    {(overlay === 'trash' || overlay === 'batch') && <Trash messages={overlay === 'batch' ? messages : undefined} changed={() => inbox.refresh(true)} close={() => setOverlay(null)}/>}
    {overlay === 'shortcuts' && <Shortcuts close={() => setOverlay(null)}/>}
    {overlay === 'command' && <Command close={() => setOverlay(null)} create={create} theme={theme} toggleTheme={toggleTheme}
      open={(panel, page) => { settingsPage.current = page ?? ''; setOverlay(panel); }} signOut={signOut} user={account.user}/>}
  </div>;
}
