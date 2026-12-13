import { useEffect, useState } from 'preact/hooks';
import { api, errorText, segment } from './api';

type Rule = { id: string; action: 'allow' | 'block'; matchType: string; pattern: string; hitCount: number };
const types: Record<string, string> = { sender: '发件人', domain: '域名', subject: '主题关键词' };

export function FilterSettings({ admin }: { admin: boolean }) {
  const [scope, setScope] = useState('user');
  const [rules, setRules] = useState<Rule[]>();
  const [action, setAction] = useState('block');
  const [match, setMatch] = useState('sender');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const query = '?scope=' + scope;
  const load = (signal?: AbortSignal) => api<{ rules: Rule[] }>('/v2/filters' + query, 'GET', undefined, signal).then(result => setRules(result.rules));
  useEffect(() => {
    const request = new AbortController();
    setRules(undefined); setError(''); setNotice('');
    void load(request.signal).catch(failure => { if (!request.signal.aborted) setError(errorText(failure)); });
    return () => request.abort();
  }, [scope]);
  async function mutate(run: () => Promise<void>) {
    setBusy(true); setError(''); setNotice('');
    try { await run(); await load(); }
    catch (failure) { setError(errorText(failure)); }
    finally { setBusy(false); }
  }
  return <section><h3>反垃圾规则</h3>
    {admin && <label>规则范围<select value={scope} disabled={busy} onChange={event => setScope(event.currentTarget.value)}>
      <option value="user">我的规则</option><option value="global">全站规则</option></select></label>}
    <form class="stack" onSubmit={event => {
      event.preventDefault(); const form = event.currentTarget; const values = new FormData(form);
      if (values.has('trash') && !window.confirm('将该发件人或域名的旧信移入回收站？')) return;
      void mutate(async () => {
        const { moved } = await api<{ moved: number }>('/v2/filters', 'POST', {
          scope, action, matchType: match, pattern: values.get('pattern'), trashExisting: values.has('trash'),
        });
        const input = form.elements.namedItem('pattern');
        if (input instanceof HTMLInputElement) input.value = '';
        setNotice(moved ? '已添加规则，旧信移入回收站 ' + moved + ' 封。' : '已添加规则。');
      });
    }}>
      <div class="form-columns">
        <label>动作<select value={action} onChange={event => setAction(event.currentTarget.value)}><option value="block">拉黑</option><option value="allow">放行</option></select></label>
        <label>匹配<select value={match} onChange={event => setMatch(event.currentTarget.value)}>{Object.entries(types).map(([id, label]) => <option key={id} value={id}>{label}</option>)}</select></label>
      </div>
      <label>规则内容<input name="pattern" maxLength={254} required placeholder={match === 'sender' ? 'mail@example.org' : match === 'domain' ? 'example.org' : '主题关键词'}/></label>
      {action === 'block' && match !== 'subject' && <label class="check"><input type="checkbox" name="trash"/>同时将本人匹配的旧信移入回收站</label>}
      <button type="submit" class="primary" disabled={busy}>添加规则</button>
    </form>
    <p class="muted">白名单优先。域名规则精确匹配整个域名。</p>
    {rules?.map(rule => <div key={rule.id} class="inline between trash-row">
      <span>{rule.action === 'allow' ? '放行' : '拦截'} · {types[rule.matchType]} · {rule.pattern} · {rule.hitCount} 次</span>
      <button type="button" disabled={busy} onClick={() => void mutate(async () => { await api('/v2/filters/' + segment(rule.id) + query, 'DELETE'); })}>移除</button>
    </div>)}
    {rules && !rules.length && <p class="muted">当前范围暂无规则。</p>}
    {notice && <p role="status">{notice}</p>}{error && <p role="alert" class="error">{error}</p>}
  </section>;
}
