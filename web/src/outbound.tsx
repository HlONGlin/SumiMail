import { useEffect, useRef, useState } from 'preact/hooks';
import { api, errorText, segment, type Mailbox, type MailDetail } from './api';
import { formatTime } from './ui';

const path = '/v2/admin/outbound';
const modes = { off: '关闭', verified: '仅已验证地址', paid: '付费 · 允许外部地址' };
interface Policy {
  mode: keyof typeof modes; targets: string[]; bound: boolean; canSend: boolean;
  month: string; used: number; cap: number;
}

export function Outbound() {
  const [policy, setPolicy] = useState<Policy>();
  const [boxes, setBoxes] = useState<Mailbox[]>([]);
  const [box, setBox] = useState('');
  const [tab, setTab] = useState('写信');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const [result, setResult] = useState('');
  const [to, setTo] = useState('');
  const [subject, setSubject] = useState('');
  const [text, setText] = useState('');
  const attempt = useRef('');
  useEffect(() => {
    void Promise.all([api<Policy>(path), api<{ mailboxes: Mailbox[] }>('/v2/mailboxes')]).then(([state, data]) => {
      setPolicy(state); setBoxes(data.mailboxes); setBox(data.mailboxes[0]?.id ?? '');
      if (state.mode === 'off') setTab('发信设置');
    }).catch(e => setError(errorText(e) + ' · 请检查 D1 迁移 0005。'));
  }, []);
  if (!policy) return <p role="status">{error || '加载中…'}</p>;
  const paid = policy.mode === 'paid';
  const sender = boxes.find(item => item.id === box)?.address;
  async function send() {
    if (!policy?.canSend || busy || !sender) return;
    if (!confirm(`${sender} → ${to}\n${paid ? '已启用付费模式，可能产生费用。' : '请确认此地址仍在 Cloudflare 已验证列表中。'}确认发送？`)) return;
    setError(''); setResult(''); setBusy(true);
    attempt.current ||= crypto.randomUUID();
    try {
      const response = await api<{ messageId: string; saved: boolean }>(path + '/send', 'POST', {
        id: attempt.current, emailId: box, to, subject, text, confirmPaid: paid,
      });
      setResult(`Cloudflare 已受理，非投递回执。${response.saved ? '' : '本地存档失败，请勿重发。'} ${response.messageId}`);
      setSubject(''); setText(''); setTo(''); attempt.current = '';
    } catch (e) { setError(errorText(e) + ' 请核对 Cloudflare 记录后再操作，避免重复发送。'); }
    finally {
      await api<Policy>(path).then(setPolicy).catch(() => setError('额度刷新失败，请重新打开面板。'));
      setBusy(false);
    }
  }
  return <section class="outbound">
    <div class="inline">{['写信', '已发送', '发信设置'].map(name => <button key={name} disabled={busy} aria-pressed={tab === name}
      onClick={() => { setTab(name); setError(''); setResult(''); }}>{name}</button>)}</div>
    <small class="muted">{modes[policy.mode]} · {policy.month} UTC 本站尝试 {policy.used} / {policy.cap} 次</small>
    {tab === '发信设置' ? <PolicyForm policy={policy} saved={state => { setPolicy(state); setTo(''); setResult('发信设置已保存'); attempt.current = ''; }}/>
      : !boxes.length ? <p>请先创建发件邮箱。</p> : <>
        <label>发件邮箱<select disabled={busy} value={box} onChange={event => { setBox(event.currentTarget.value); attempt.current = ''; }}>
          {boxes.map(item => <option value={item.id} key={item.id}>{item.address}</option>)}
        </select></label>
        {tab === '已发送' ? <Sent key={box} box={box}/> : !policy.canSend ? <p>发送已关闭或达到本站上限，请查看发信设置。</p> :
          <form onSubmit={event => { event.preventDefault(); void send(); }} onInput={() => { attempt.current = ''; setResult(''); }}>
            <label>收件人{paid ? <input type="email" required maxLength={254} disabled={busy} value={to} onInput={e => setTo(e.currentTarget.value)}/>
              : <select required disabled={busy} value={to} onChange={e => setTo(e.currentTarget.value)}><option value="">选择已验证地址</option>{policy.targets.map(item => <option key={item}>{item}</option>)}</select>}</label>
            <label>主题<input required disabled={busy} value={subject} maxLength={200} onInput={e => setSubject(e.currentTarget.value)}/></label>
            <label>正文<textarea rows={7} required disabled={busy} value={text} maxLength={12000} onInput={e => setText(e.currentTarget.value)}/></label>
            <button type="submit" class="primary" disabled={busy}>{busy ? '提交中…' : paid ? '发送 · 可能计费' : '发送到已验证地址'}</button>
          </form>}
      </>}
    {error && <p class="error" role="alert">{error}</p>}{result && <p role="status">{result}</p>}
  </section>;
}

function PolicyForm({ policy, saved }: { policy: Policy; saved: (policy: Policy) => void }) {
  const [mode, setMode] = useState(policy.mode);
  const [cap, setCap] = useState(String(policy.cap));
  const [list, setList] = useState(policy.targets.join('\n'));
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  async function save() {
    const targets = mode === 'verified' ? list.split(/\s+/).filter(Boolean) : policy.targets;
    if (mode === 'paid' && !confirm('确认已在 Cloudflare 开通 Workers Paid，允许本站发送可能计费的外部邮件？此操作不会代购套餐。')) return;
    if (mode === 'verified' && !confirm('确认名单中的地址均已在本 Cloudflare 账户验证？本站不会自动同步验证状态。')) return;
    setBusy(true); setError('');
    try { saved(await api<Policy>(path, 'PUT', { mode, cap: Number(cap), targets, confirmPaid: mode === 'paid', confirmVerified: mode === 'verified' })); }
    catch (e) { setError(errorText(e)); } finally { setBusy(false); }
  }
  return <form onSubmit={e => { e.preventDefault(); void save(); }}>
    <label>Cloudflare 原生发信<select disabled={busy} value={mode} onChange={e => setMode(e.currentTarget.value as Policy['mode'])}>
      {Object.entries(modes).map(([id, name]) => <option key={id} value={id}>{name}</option>)}
    </select></label>
    {!policy.bound && <p class="error">缺少 EMAIL 发信绑定。</p>}
    <small>免费：已配置 Email Routing 的域名可发给本账户已验证的目标地址。外部发信需在 Email Sending 接入发件域名。</small>
    {mode === 'verified' && <label>已验证的目标地址（每行一个，最多 50 个）<textarea required rows={3} value={list} onInput={e => setList(e.currentTarget.value)}/>
      <small>名单手动维护，不代替 Cloudflare 验证。付费账户若填错或移除验证，可能计费。</small></label>}
    <label>本站每月发送尝试上限<input type="number" min="1" max="100000" required value={cap} onInput={e => setCap(e.currentTarget.value)}/></label>
    <small class="muted">UTC 自然月，两种模式共用，失败也计入。不是 Cloudflare 账单上限。</small>
    <div class="managed-user"><strong>Workers Paid · 账户最低 $5/月</strong><small>含每月 3,000 封计费邮件，超出 $0.35 / 千封。发往本账户已验证地址不计入。此处不会购买套餐，实际以 Cloudflare 账单为准。</small></div>
    <button class="primary" type="submit" disabled={busy || (!policy.bound && mode !== 'off')}>保存发信设置</button>
    {error && <p role="alert" class="error">{error}</p>}
  </form>;
}

function Sent({ box }: { box: string }) {
  const [items, setItems] = useState<MailDetail[]>();
  const [error, setError] = useState('');
  useEffect(() => {
    void api<{ messages: MailDetail[] }>('/emails/' + segment(box) + '?type=sent').then(page => setItems(page.messages)).catch(e => setError(errorText(e)));
  }, [box]);
  return <><small>最近 20 封 · 仅代表 Cloudflare 已受理</small>
    {items?.map(item => <details class="managed-user" key={item.id}><summary>{formatTime(item.sent_at)} · {item.subject}</summary>
      <small>{item.to_address}</small><div class="letter-body">{item.content}</div></details>)}
    {!items?.length && <p>{error || (items ? '暂无记录' : '加载中…')}</p>}
  </>;
}
