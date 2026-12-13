import { useEffect, useState } from 'preact/hooks';
import { api, errorText, segment, type Account, type ApiKey, type Webhook } from './api';
import { setDesktopEnabled } from './desktop';
import { desktopEnabled, soundKey } from './desktop-preference';
import { prepareSound } from './mail-sound';
import { ConfigSettings, ShieldSettings, UserSettings } from './admin-settings';
import { Copy, formatTime, fullDate, Modal } from './ui';
import { lazyPanel } from './lazy';
import { FilterSettings } from './filter-settings';

const Outbound = lazyPanel(() => import('./outbound').then(module => module.Outbound));

export function Settings({ initial, account, close, configChanged, signOut }: {
  initial: string; account: Account; close: () => void; configChanged: () => Promise<void>; signOut: () => void;
}) {
  const [active, setActive] = useState(initial || '账户安全');
  const roles = account.user.roles.map(role => role.name);
  const admin = roles.includes('emperor');
  const canUseKeys = admin || roles.includes('duke');
  const canHook = canUseKeys || roles.includes('knight');
  const panels = [
    { title: '账户安全', content: () => <AccountSettings account={account} changed={configChanged} signOut={signOut}/> },
    ...(canUseKeys ? [{ title: 'API 密钥', content: () => <KeySettings/> }] : []),
    { title: '通知推送', content: () => <><DesktopSettings/>{canHook && <><WebhookSettings/><PushSettings admin={admin}/></>}</> },
    ...(canHook ? [{ title: '反垃圾规则', content: () => <FilterSettings admin={admin}/> }] : []),
    ...(admin ? [
      { title: '写邮件', content: () => <Outbound/> },
      { title: '用户管理', content: () => <UserSettings self={account.user.id}/> },
      { title: '站点配置', content: () => <ConfigSettings changed={configChanged}/> },
      { title: '安全盾', content: () => <ShieldSettings/> },
    ] : []),
  ];
  const panel = panels.find(item => item.title === active) ?? panels[0];
  return <Modal title="设置与管理中心" size="wide" close={close}>
    <div class="management">
      <nav aria-label="管理中心栏目">{panels.map(item => <button type="button" key={item.title} aria-pressed={panel === item} onClick={() => setActive(item.title)}>{item.title}</button>)}</nav>
      <div class="settings" key={panel.title}>{panel.content()}</div>
    </div>
  </Modal>;
}

function AccountSettings({ account, changed, signOut }: { account: Account; changed: () => Promise<void>; signOut: () => void }) {
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState('');
  const [error, setError] = useState('');
  return <section>
    <div class="inline between"><div><h3>{account.user.name}</h3><p class="muted">@{account.user.username} · GitHub {account.githubLinked ? '已绑定' : '未绑定'}</p></div>
      <button type="button" onClick={signOut}>退出登录</button></div>
    <div class="inline">{account.user.roles.map(role => <span class="role-badge" key={role.name}>{role.name}</span>)}</div>
    <form class="stack" onSubmit={async event => {
      event.preventDefault(); const form = event.currentTarget; const fields = new FormData(form);
      setBusy(true); setMessage(''); setError('');
      try {
        const { username } = await api<{ username: string }>('/v2/account/password', 'POST', {
          oldPassword: fields.get('oldPassword'), password: fields.get('password'), username: fields.get('username') || undefined,
        });
        form.reset(); await changed(); setMessage('密码已保存。登录用户名为 ' + username + '。');
      } catch (failure) { setError(errorText(failure)); } finally { setBusy(false); }
    }}>
      <h3>{account.hasPassword ? '修改本地密码' : '设置本地密码'}</h3>
      {account.hasPassword && <label>当前密码<input name="oldPassword" type="password" autocomplete="current-password" required/></label>}
      {!account.hasUsername && <label>本地用户名<input name="username" autocomplete="username" maxLength={20} pattern="[A-Za-z0-9_\-]+" placeholder="留空自动分配"/></label>}
      <label>新密码<input name="password" type="password" autocomplete="new-password" minLength={8} maxLength={4096} required/></label>
      <button type="submit" class="primary" disabled={busy}>保存密码</button>
    </form>
    {message && <p role="status">{message}</p>}{error && <p role="alert" class="error">{error}</p>}
  </section>;
}
function DesktopSettings() {
  const [enabled, setEnabled] = useState(desktopEnabled);
  const [sound, setSound] = useState(() => desktopEnabled(soundKey));
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  return <section><h3>桌面通知</h3><label class="check"><input type="checkbox" checked={enabled} disabled={busy} onChange={async event => {
    const input = event.currentTarget;
    const value = input.checked; setError(''); setBusy(true);
    try { await setDesktopEnabled(value); setEnabled(value); }
    catch (failure) { input.checked = enabled; setError(errorText(failure)); }
    finally { setBusy(false); }
  }}/>桌面浏览器来信提醒</label>
    <label class="check"><input type="checkbox" checked={sound} onChange={event => {
      const active = event.currentTarget.checked;
      try {
        if (active) prepareSound();
        localStorage.setItem(soundKey, String(active)); setSound(active);
      } catch (failure) { event.currentTarget.checked = sound; setError(errorText(failure)); }
    }}/>新信提示音</label>{error && <p role="alert" class="error">{error}</p>}</section>;
}

interface PushConfig { webhookSigned: boolean; telegramEnabled: boolean; telegramChatId: string; telegramTokenSet: boolean;
  telegramMode: string; telegramWebhookActive: boolean; telegramAlertEnabled: boolean }
function PushSettings({ admin }: { admin: boolean }) {
  const [config, setConfig] = useState<PushConfig>();
  const [busy, setBusy] = useState(false);
  const [status, setStatus] = useState('');
  const [error, setError] = useState('');
  const load = () => api<PushConfig>('/v2/notifications').then(setConfig);
  useEffect(() => { void load().catch(failure => setError(errorText(failure))); }, []);
  async function run(action: () => Promise<void>, message: string) {
    setBusy(true); setStatus(''); setError('');
    try { await action(); setStatus(message); }
    catch (failure) { setError(errorText(failure)); } finally { setBusy(false); }
  }
  return <section><h3>推送签名与 Telegram</h3>
    {config && <form class="stack" onSubmit={event => {
      event.preventDefault(); const form = event.currentTarget; const fields = new FormData(form);
      const secret = fields.get('webhookSecret'); const bot = fields.get('telegramBotToken');
      void run(async () => {
        await api('/v2/notifications', 'POST', {
          telegramEnabled: fields.has('telegramEnabled'), telegramChatId: String(fields.get('telegramChatId')).trim(),
          telegramMode: fields.get('telegramMode'), telegramAlertEnabled: admin ? fields.has('telegramAlertEnabled') : undefined,
          webhookSecret: fields.has('clearWebhook') ? null : secret || undefined,
          telegramBotToken: fields.has('clearTelegram') ? null : bot || undefined,
        });
        form.reset(); await load();
      }, '推送设置已保存。');
    }}>
      <label>Webhook 签名密钥<input name="webhookSecret" type="password" maxLength={512} autocomplete="new-password" placeholder={config.webhookSigned ? '已设置，留空保留' : '可选'}/></label>
      {config.webhookSigned && <label class="check"><input type="checkbox" name="clearWebhook"/>清空 Webhook 签名密钥</label>}
      <label class="check"><input name="telegramEnabled" type="checkbox" defaultChecked={config.telegramEnabled}/>启用 Telegram 来信推送</label>
      <label>Telegram 推送策略<select name="telegramMode" defaultValue={config.telegramMode}>
        <option value="smart">智能推荐：验证码 + 永久/收藏箱</option><option value="otp">仅验证码</option>
        <option value="all">全部来信</option><option value="off">暂停推送</option>
      </select></label>
      {admin && <label class="check"><input name="telegramAlertEnabled" type="checkbox" defaultChecked={config.telegramAlertEnabled}/>接收安全盾异常告警</label>}
      <label>Telegram Chat ID<input name="telegramChatId" defaultValue={config.telegramChatId} maxLength={21}/></label>
      <label>Telegram Bot Token<input name="telegramBotToken" type="password" maxLength={121} autocomplete="new-password" placeholder={config.telegramTokenSet ? '已设置，留空保留' : 'Bot Token'}/></label>
      {config.telegramTokenSet && <label class="check"><input type="checkbox" name="clearTelegram"/>清空 Bot Token</label>}
      <div class="inline"><button type="submit" class="primary" disabled={busy}>保存推送设置</button>
        <button type="button" disabled={busy || !config.telegramTokenSet || !config.telegramChatId} onClick={() => void run(async () => {
          await api('/v2/notifications/telegram/test', 'POST');
        }, 'Telegram 测试已送达。')}>发送 Telegram 测试</button></div>
    </form>}
    {config && <section>
      <div class="inline between"><h3>Telegram 双向控制台</h3><span class="role-badge">{config.telegramWebhookActive ? 'Webhook 已激活' : 'Webhook 未激活'}</span></div>
      <p class="muted">先保存 Chat ID 与 Bot Token。激活需使用 HTTPS，且会替换该 Bot 的 Webhook。在群组中，群成员可操作此账号的邮件和邮箱。</p>
      <div class="inline">
        <button type="button" disabled={busy || config.telegramWebhookActive || !config.telegramTokenSet || !config.telegramChatId} onClick={() => void run(async () => {
          await api('/v2/notifications/telegram/webhook', 'POST'); await load();
        }, '双向控制台已激活。')}>一键激活 TG 双向控制台</button>
        <button type="button" disabled={busy || !config.telegramWebhookActive} onClick={() => void run(async () => {
          await api('/v2/notifications/telegram/webhook', 'DELETE'); await load();
        }, '双向 Webhook 已停用。')}>停用双向 Webhook</button>
      </div>
    </section>}
    {status && <p role="status">{status}</p>}{error && <p role="alert" class="error">{error}</p>}
  </section>;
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
  async function mutate(path: string, method: 'POST' | 'PATCH' | 'DELETE' = 'POST', data?: unknown, form?: HTMLFormElement) {
    setBusy(true);
    setError('');
    setSecret('');
    try {
      const result = await api<{ key?: string }>(path, method, data);
      setSecret(result.key ?? '');
      form?.reset();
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
      if (name) void mutate('/api-keys', 'POST', { name }, form);
    }}><input name="name" placeholder="密钥名称" aria-label="密钥名称" required maxLength={128}/><button type="submit" disabled={busy}>新建密钥</button></form>
    {secret && <div class="secret"><p>请复制新密钥。关闭面板后无法再次查看。</p><code>{secret}</code><Copy value={secret} label="复制密钥" className="primary"/><button type="button" onClick={() => setSecret('')}>隐藏</button></div>}
    {error && <p class="error" role="alert">{error}</p>}
    {keys?.length === 0 && <p class="muted">暂无密钥。</p>}
    {keys?.map(key => <div class="key-row" key={key.id}>
      <div class="grow"><strong>{key.name}</strong><small class="muted">{key.enabled ? '已启用' : '已吊销'}{key.expiresAt ? ' · 到期 ' + formatTime(key.expiresAt, fullDate) : ''}</small></div>
      <button type="button" disabled={busy} onClick={() => {
        if (window.confirm('轮换「' + key.name + '」？旧密钥将失效。')) void mutate('/api-keys/' + segment(key.id) + '/rotate');
      }}>轮换</button>
      {key.enabled ? <button type="button" disabled={busy} onClick={() => {
        if (window.confirm('吊销「' + key.name + '」？')) void mutate('/api-keys/' + segment(key.id) + '/revoke');
      }}>吊销</button> : <button type="button" disabled={busy} onClick={() => {
        void mutate('/api-keys/' + segment(key.id), 'PATCH', { enabled: true });
      }}>启用</button>}
      <button type="button" class="danger" disabled={busy} onClick={() => {
        if (window.confirm('永久删除密钥「' + key.name + '」？此操作不可恢复。')) void mutate('/api-keys/' + segment(key.id), 'DELETE');
      }}>删除</button>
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
