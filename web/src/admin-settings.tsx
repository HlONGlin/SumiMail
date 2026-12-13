import { useEffect, useState } from 'preact/hooks';
import { api, errorText, segment, type SecurityStats, type SiteConfig } from './api';
import { ExpiryOptions } from './box-fields';

const roles = ['civilian', 'knight', 'duke'];
function RoleOptions() { return <>{roles.map(role => <option key={role}>{role}</option>)}</>; }

interface ManagedUser {
  id: string; username: string | null; name: string | null; email: string | null;
  githubLinked: boolean; roles: string[]; activeMailboxes: number; receivedMessages: number;
}
interface UserPage { users: ManagedUser[]; nextOffset: number | null }

export function UserSettings({ self }: { self: string }) {
  const [list, setList] = useState<UserPage>();
  const [search, setSearch] = useState('');
  const [offset, setOffset] = useState(0);
  const [version, setVersion] = useState(0);
  const [busy, setBusy] = useState(false);
  const [status, setStatus] = useState('');
  const [error, setError] = useState('');
  const [editing, setEditing] = useState('');
  useEffect(() => {
    const request = new AbortController();
    void api<UserPage>('/v2/admin/users?search=' + segment(search) + '&offset=' + offset, 'GET', undefined, request.signal)
      .then(result => { if (!request.signal.aborted) setList(result); })
      .catch(failure => { if (!request.signal.aborted) setError(errorText(failure)); });
    return () => request.abort();
  }, [search, offset, version]);

  async function mutate(action: () => Promise<string>) {
    setBusy(true); setStatus(''); setError('');
    try { setStatus(await action()); setVersion(value => value + 1); }
    catch (failure) { setError(errorText(failure)); } finally { setBusy(false); }
  }
  return <section><h3>用户管理</h3>
    <details><summary>新建用户</summary><form class="stack admin-form" onSubmit={event => {
      event.preventDefault(); const form = event.currentTarget; const fields = new FormData(form);
      void mutate(async () => {
        await api('/v2/admin/users', 'POST', {
          username: fields.get('username'), password: fields.get('password'), role: fields.get('role'),
          name: fields.get('name') || undefined, email: fields.get('email') || undefined,
        });
        form.reset(); setOffset(0); setSearch(''); return '用户已创建。';
      });
    }}><div class="form-columns">
      <label>用户名<input name="username" maxLength={20} required autocomplete="off"/></label>
      <label>初始密码<input name="password" type="password" minLength={8} maxLength={4096} required autocomplete="new-password"/></label>
      <label>昵称<input name="name" maxLength={128}/></label><label>邮箱<input name="email" type="email" maxLength={254}/></label>
      <label>角色<select name="role" aria-label="角色"><RoleOptions/></select></label></div>
      <button type="submit" class="primary" disabled={busy}>创建用户</button>
    </form></details>
    <form class="inline" onSubmit={event => { event.preventDefault(); setOffset(0); setSearch(String(new FormData(event.currentTarget).get('search')).trim()); }}>
      <input type="search" name="search" aria-label="搜索用户" placeholder="用户名、昵称或邮箱" maxLength={254}/><button type="submit">搜索用户</button>
    </form>
    {status && <p role="status">{status}</p>}{error && <p class="error" role="alert">{error}</p>}
    {list?.users.length === 0 && <p class="muted">暂无匹配用户。</p>}
    {list?.users.map(user => {
      const name = user.username || user.name || user.email || user.id;
      const protectedUser = user.id === self || user.roles.includes('emperor');
      const path = '/v2/admin/users/' + segment(user.id);
      return <div class="managed-user" key={user.id}>
        <div class="inline between"><strong>{name}</strong><div class="inline">{user.roles.map(role => <span key={role} class="role-badge">{role}</span>)}</div></div>
        <small class="muted">{[user.name && user.name !== name ? user.name : '', user.email, user.githubLinked ? 'GitHub 已绑定' : '', user.activeMailboxes + ' 个活跃邮箱', user.receivedMessages + ' 封收信'].filter(Boolean).join(' · ')}</small>
        {!protectedUser && <form class="inline" onSubmit={event => {
          event.preventDefault(); const role = new FormData(event.currentTarget).get('role');
          void mutate(async () => { await api(path + '/role', 'PATCH', { role }); return '角色已更新。'; });
        }}>
          <select name="role" aria-label={'调整 ' + name + ' 的角色'} defaultValue={user.roles[0] || 'civilian'} key={user.roles.join()}><RoleOptions/></select>
          <button type="submit" disabled={busy}>更新角色</button>
          <button type="button" disabled={busy} onClick={() => setEditing(editing === user.id ? '' : user.id)}>重置密码</button>
          <button type="button" class="danger" disabled={busy} onClick={() => {
            if (window.confirm('删除 ' + name + '、其邮箱与邮件？')) void mutate(async () => { await api(path, 'DELETE'); return '用户已删除。'; });
          }}>删除用户</button>
        </form>}
        {editing === user.id && <form class="inline" onSubmit={event => {
          event.preventDefault(); const password = new FormData(event.currentTarget).get('password');
          void mutate(async () => {
            const result = await api<{ username: string }>(path + '/password', 'PATCH', { password });
            setEditing(''); return '密码已重置。登录用户名为 ' + result.username + '。';
          });
        }}><input name="password" type="password" aria-label="重置用户密码" minLength={8} maxLength={4096} required autocomplete="new-password"/>
          <button type="submit" disabled={busy}>确认重置</button></form>}
      </div>;
    })}
    {list && (offset > 0 || list.nextOffset !== null) && <div class="inline">
      <button type="button" disabled={!offset} onClick={() => setOffset(Math.max(0, offset - 30))}>上一页</button>
      <button type="button" disabled={list.nextOffset === null} onClick={() => setOffset(list.nextOffset ?? offset)}>下一页</button>
    </div>}
  </section>;
}

export function ConfigSettings({ changed }: { changed: () => Promise<void> }) {
  const [config, setConfig] = useState<SiteConfig>();
  const [domains, setDomains] = useState<string[]>([]);
  const [candidate, setCandidate] = useState('');
  const [message, setMessage] = useState('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    const request = new AbortController();
    void api<SiteConfig>('/config', 'GET', undefined, request.signal).then(value => {
      setConfig(value); setDomains([...new Set(value.emailDomains.split(',').map(domain => domain.trim()).filter(Boolean))]);
    }).catch(failure => { if (!request.signal.aborted) setError(errorText(failure)); });
    return () => request.abort();
  }, []);
  function addDomain() {
    const domain = candidate.trim().toLowerCase();
    if (!/^(?=.{1,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(domain)) {
      setError('请输入有效域名。'); return;
    }
    if (!domains.includes(domain)) setDomains([...domains, domain]);
    setError(''); setCandidate('');
  }
  async function run(action: () => Promise<string>) {
    setBusy(true); setMessage(''); setError('');
    try { setMessage(await action()); }
    catch (failure) { setError(errorText(failure)); } finally { setBusy(false); }
  }
  return <section><h3>站点配置</h3>
    {config && <form class="stack" onSubmit={event => {
      event.preventDefault(); const form = event.currentTarget; const fields = new FormData(form);
      const secret = String(fields.get('secretKey')).trim();
      void run(async () => {
        await api('/config', 'POST', {
          emailDomains: domains.join(','), maxEmails: fields.get('maxEmails'), defaultRole: fields.get('defaultRole'),
          defaultExpiry: Number(fields.get('defaultExpiry')), adminContact: fields.get('adminContact'), siteNotice: fields.get('siteNotice'),
          allowGithubSignup: fields.has('allowGithubSignup'), allowPasswordSignup: fields.has('allowPasswordSignup'),
          turnstile: { enabled: fields.has('turnstile'), siteKey: fields.get('siteKey'), secretKey: secret || undefined, clearSecretKey: fields.has('clearSecretKey') },
        });
        (form.elements.namedItem('secretKey') as HTMLInputElement).value = '';
        (form.elements.namedItem('clearSecretKey') as HTMLInputElement).checked = false;
        await changed(); return '站点配置已保存。';
      });
    }}>
      <div><h4>收件域名</h4><p class="muted">请保留现有外部邮箱域名及其收件路由。</p></div>
      <div class="inline domain-list">{domains.map(domain => <span class="domain-tag" key={domain}>{domain}<button type="button" aria-label={'移除 ' + domain} onClick={() => setDomains(domains.filter(item => item !== domain))}>×</button></span>)}</div>
      <div class="inline"><input aria-label="新收件域名" placeholder="mail.example.org" value={candidate} onInput={event => setCandidate(event.currentTarget.value)} onKeyDown={event => {
        if (event.key === 'Enter') { event.preventDefault(); addDomain(); }
      }}/><button type="button" onClick={addDomain} disabled={!candidate.trim()}>添加域名</button></div>
      <div class="form-columns">
        <label>普通用户邮箱配额<input name="maxEmails" type="number" min={1} max={100000} defaultValue={config.maxEmails} required/></label>
        <label>默认角色<select name="defaultRole" defaultValue={config.defaultRole}><RoleOptions/></select></label>
        <label>默认建箱有效期<select name="defaultExpiry" aria-label="默认建箱有效期" defaultValue={String(config.defaultExpiry)}><ExpiryOptions/></select></label>
      </div>
      <label>管理员联络方式<input name="adminContact" defaultValue={config.adminContact} maxLength={1000}/></label>
      <label>站点公告<input name="siteNotice" defaultValue={config.siteNotice} maxLength={1000}/></label>
      <label class="check"><input name="allowGithubSignup" type="checkbox" defaultChecked={config.allowGithubSignup}/>允许 GitHub 新用户注册</label>
      <label class="check"><input name="allowPasswordSignup" type="checkbox" defaultChecked={config.allowPasswordSignup}/>开放账号密码注册</label>
      <label class="check"><input name="turnstile" type="checkbox" defaultChecked={config.turnstile.enabled}/>启用 Turnstile</label>
      <label>Turnstile Site Key<input name="siteKey" defaultValue={config.turnstile.siteKey} maxLength={512}/></label>
      <label>新 Turnstile Secret Key<input name="secretKey" type="password" autocomplete="new-password" placeholder="留空保留当前密钥" maxLength={512}/></label>
      <label class="check"><input name="clearSecretKey" type="checkbox"/>清空密钥（请同时关闭 Turnstile）</label>
      <button type="submit" class="primary" disabled={busy || !domains.length}>保存站点配置</button>
    </form>}
    <div class="inline"><button type="button" class="danger" disabled={busy} onClick={() => {
      if (window.confirm('立即清理全站过期邮箱及其中的邮件？')) void run(async () => {
        const { deleted } = await api<{ deleted: number }>('/v2/admin/cleanup', 'POST'); return '已清理 ' + deleted + ' 个过期邮箱。';
      });
    }}>手动清理过期邮箱</button></div>
    {message && <p role="status">{message}</p>}{error && <p class="error" role="alert">{error}</p>}
  </section>;
}

interface Overview extends SecurityStats {
  users: number; activeMailboxes: number; permanentMailboxes: number; receivedMessages: number; realtimeMode: string;
}
export function ShieldSettings() {
  const [stats, setStats] = useState<Overview>();
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  async function load(signal?: AbortSignal) {
    setBusy(true); setError('');
    try { setStats(await api<Overview>('/v2/admin/overview', 'GET', undefined, signal)); }
    catch (failure) { if (!signal?.aborted) setError(errorText(failure)); }
    finally { if (!signal?.aborted) setBusy(false); }
  }
  useEffect(() => { const request = new AbortController(); void load(request.signal); return () => request.abort(); }, []);
  const paths: Record<string, string> = { vod: 'VOD', php: 'PHP', wordpress: 'WordPress', probes: '探测', malformed: '异常路径', ip: 'IP 限流', key: 'Key 限流', login: '登录限流', telegram: 'Telegram 限流' };
  return <section><div class="inline between"><h3>边缘安全盾</h3><button type="button" disabled={busy} onClick={() => void load()}>刷新统计</button></div>
    {stats && <><dl class="shield">{Object.entries({ '用户总数': stats.users, '活跃邮箱': stats.activeMailboxes, '永久邮箱': stats.permanentMailboxes, '总收信数': stats.receivedMessages }).map(([name, count]) =>
      <div key={name}><dt>{name}</dt><dd>{count}</dd></div>)}</dl>
      <p class="muted">实时模式 {stats.realtimeMode} · 当前实例路径拦截 {stats.blocked} 次 · 垃圾邮件拦截 {stats.spamBlocked} 封</p>
      <dl class="shield">{Object.entries({ ...stats.paths, ...stats.rateLimited }).map(([name, count]) => <div key={name}><dt>{paths[name] ?? name}</dt><dd>{count}</dd></div>)}</dl>
    </>}{error && <p class="error" role="alert">{error}</p>}
  </section>;
}
