import { useEffect, useState } from 'preact/hooks';
import { api, errorText, segment, type Account, type ApiKey, type SecurityStats, type SiteConfig, type Webhook } from './api';
import { Copy, formatTime, fullDate, Modal } from './ui';

export function Settings({ account, close, configChanged, signOut }: {
  account: Account; close: () => void; configChanged: () => Promise<void>; signOut: () => void;
}) {
  const roles = account.user.roles.map(role => role.name);
  const admin = roles.includes('emperor');
  const canUseKeys = admin || roles.includes('duke');
  const canHook = canUseKeys || roles.includes('knight');
  return <Modal title="设置与安全" size="wide" close={close}>
    <div class="settings">
      <div class="inline between"><div><strong>{account.user.name}</strong> <span class="muted">@{account.user.username}</span></div><button type="button" onClick={signOut}>退出登录</button></div>
      {canUseKeys && <KeySettings/>}
      {canHook && <WebhookSettings/>}
      {admin && <><ConfigSettings changed={configChanged}/><ShieldSettings/></>}
    </div>
  </Modal>;
}

function KeySettings() {
  const [keys, setKeys] = useState<ApiKey[]>();
  const [secret, setSecret] = useState('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  async function load(signal?: AbortSignal) {
    setKeys((await api<{ apiKeys: ApiKey[] }>('/api-keys', 'GET', undefined, signal)).apiKeys);
  }
  useEffect(() => {
    const request = new AbortController();
    void load(request.signal).catch(failure => { if (!request.signal.aborted) setError(errorText(failure)); });
    return () => request.abort();
  }, []);
  async function mutate(path: string, data?: unknown) {
    setBusy(true);
    setError('');
    setSecret('');
    try {
      const result = await api<{ key?: string }>(path, 'POST', data);
      setSecret(result.key ?? '');
      await load();
    } catch (failure) { setError(errorText(failure)); }
    finally { setBusy(false); }
  }
  return <section>
    <h3>API Key</h3>
    <form class="inline" onSubmit={event => {
      event.preventDefault();
      const form = event.currentTarget;
      const name = String(new FormData(form).get('name')).trim();
      if (name) void mutate('/api-keys', { name });
    }}><input name="name" placeholder="密钥名称" aria-label="密钥名称" required maxLength={128}/><button type="submit" disabled={busy}>新建密钥</button></form>
    {secret && <div class="secret"><p>请复制新密钥。关闭面板后无法再次查看。</p><code>{secret}</code><Copy value={secret} label="复制密钥" className="primary"/><button type="button" onClick={() => setSecret('')}>隐藏</button></div>}
    {error && <p class="error" role="alert">{error}</p>}
    {keys?.length === 0 && <p class="muted">暂无密钥。</p>}
    {keys?.map(key => <div class="key-row" key={key.id}>
      <div class="grow"><strong>{key.name}</strong><small class="muted">{key.enabled ? '已启用' : '已吊销'}{key.expiresAt ? ' · 到期 ' + formatTime(key.expiresAt, fullDate) : ''}</small></div>
      <button type="button" disabled={busy} onClick={() => {
        if (window.confirm('轮换「' + key.name + '」？旧密钥将失效。')) void mutate('/api-keys/' + segment(key.id) + '/rotate');
      }}>轮换</button>
      <button type="button" class="danger" disabled={busy || !key.enabled} onClick={() => {
        if (window.confirm('吊销「' + key.name + '」？')) void mutate('/api-keys/' + segment(key.id) + '/revoke');
      }}>吊销</button>
    </div>)}
  </section>;
}

function WebhookSettings() {
  const [hook, setHook] = useState<Webhook>();
  const [message, setMessage] = useState('');
  const [problem, setProblem] = useState('');
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    const request = new AbortController();
    void api<Webhook>('/webhook', 'GET', undefined, request.signal).then(setHook).catch(failure => {
      if (!request.signal.aborted) setProblem(errorText(failure));
    });
    return () => request.abort();
  }, []);
  async function save(test = false) {
    if (!hook) return;
    setBusy(true); setMessage(''); setProblem('');
    try {
      await api(test ? '/webhook/test' : '/webhook', 'POST', test ? { url: hook.url } : hook);
      setMessage(test ? '测试通知已送达。' : 'Webhook 已保存。');
    } catch (failure) { setProblem(errorText(failure)); }
    finally { setBusy(false); }
  }
  return <section><h3>Webhook</h3>
    {hook && <form class="stack" onSubmit={event => { event.preventDefault(); void save(); }}>
      <label class="check"><input type="checkbox" checked={hook.enabled} onChange={event => setHook({ ...hook, enabled: event.currentTarget.checked })}/>启用新信通知</label>
      <label>公网 HTTPS 回调地址<input value={hook.url} placeholder="https://" type="url" required={hook.enabled} onInput={event => setHook({ ...hook, url: event.currentTarget.value })}/></label>
      <div class="inline"><button type="submit" disabled={busy}>保存 Webhook</button><button type="button" disabled={busy || !hook.url} onClick={() => void save(true)}>发送测试</button></div>
    </form>}
    {message && <p role="status">{message}</p>}{problem && <p class="error" role="alert">{problem}</p>}
  </section>;
}

function ConfigSettings({ changed }: { changed: () => Promise<void> }) {
  const [config, setConfig] = useState<SiteConfig>();
  const [message, setMessage] = useState('');
  const [problem, setProblem] = useState('');
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    const request = new AbortController();
    void api<SiteConfig>('/config', 'GET', undefined, request.signal).then(setConfig).catch(failure => {
      if (!request.signal.aborted) setProblem(errorText(failure));
    });
    return () => request.abort();
  }, []);
  return <section><h3>管理员站点配置</h3>
    {config && <form class="stack" onSubmit={async event => {
      event.preventDefault();
      const form = event.currentTarget;
      const fields = new FormData(form);
      const secret = String(fields.get('secretKey')).trim();
      setBusy(true); setMessage(''); setProblem('');
      try {
        await api('/config', 'POST', {
          emailDomains: fields.get('emailDomains'), maxEmails: fields.get('maxEmails'), defaultRole: fields.get('defaultRole'),
          adminContact: fields.get('adminContact'), turnstile: {
            enabled: fields.has('turnstile'), siteKey: fields.get('siteKey'), ...(secret ? { secretKey: secret } : {}),
          },
        });
        (form.elements.namedItem('secretKey') as HTMLInputElement).value = '';
        setMessage('站点配置已保存。');
        await changed();
      } catch (failure) { setProblem(errorText(failure)); }
      finally { setBusy(false); }
    }}>
      <label>邮件域名（逗号分隔）<input name="emailDomains" defaultValue={config.emailDomains} required/></label>
      <div class="form-columns">
        <label>邮箱配额<input name="maxEmails" type="number" min={1} max={100000} defaultValue={config.maxEmails} required/></label>
        <label>默认角色<select name="defaultRole" defaultValue={config.defaultRole}><option>civilian</option><option>knight</option><option>duke</option></select></label>
      </div>
      <label>管理员联络方式<input name="adminContact" defaultValue={config.adminContact} maxLength={1000}/></label>
      <label class="check"><input name="turnstile" type="checkbox" defaultChecked={config.turnstile.enabled}/>启用 Turnstile</label>
      <label>Turnstile Site Key<input name="siteKey" defaultValue={config.turnstile.siteKey} maxLength={512}/></label>
      <label>新 Turnstile Secret Key<input name="secretKey" type="password" autocomplete="new-password" placeholder="留空保留当前密钥" maxLength={512}/></label>
      <button type="submit" class="primary" disabled={busy}>保存站点配置</button>
    </form>}
    {message && <p role="status">{message}</p>}{problem && <p class="error" role="alert">{problem}</p>}
  </section>;
}

function ShieldSettings() {
  const [stats, setStats] = useState<SecurityStats>();
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  async function load(signal?: AbortSignal) {
    setBusy(true); setError('');
    try { setStats(await api<SecurityStats>('/v2/security/stats', 'GET', undefined, signal)); }
    catch (failure) { if (!signal?.aborted) setError(errorText(failure)); }
    finally { if (!signal?.aborted) setBusy(false); }
  }
  useEffect(() => {
    const request = new AbortController();
    void load(request.signal);
    return () => request.abort();
  }, []);
  const paths: Record<string, string> = { vod: 'VOD', php: 'PHP', wordpress: 'WordPress', probes: '探测', malformed: '异常路径' };
  const limits: Record<string, string> = { ip: 'IP 限流', key: 'Key 限流', login: '登录限流' };
  return <section><div class="inline between"><h3>边缘安全盾</h3><button type="button" disabled={busy} onClick={() => void load()}>刷新统计</button></div>
    {stats && <><p class="muted">当前 Worker 实例 · 已阻断 {stats.blocked} 次</p><dl class="shield">
      {Object.entries(stats.paths).map(([name, count]) => <div key={name}><dt>{paths[name] ?? name}</dt><dd>{count}</dd></div>)}
      {Object.entries(stats.rateLimited).map(([name, count]) => <div key={name}><dt>{limits[name] ?? name}</dt><dd>{count}</dd></div>)}
    </dl></>}{error && <p class="error" role="alert">{error}</p>}
  </section>;
}
