import { useState } from 'preact/hooks';
import { api, errorText, type Mailbox } from './api';
import { copyText, Copy, Modal } from './ui';
import { ExpiryOptions, protectedBox } from './box-fields';
import { Due, useBoxFilters } from './box-filters';

export type Selection = { selected: Set<string>; toggle: (id: string) => void };

export function Drawer({ boxes, active, select, selected, toggle, create, remove }: Selection & {
  boxes: Mailbox[]; active: string; select: (id: string) => void; create: () => void; remove: (ids: string[]) => void;
}) {
  const { rows, controls, now } = useBoxFilters(boxes);
  const removable = rows.filter(box => selected.has(box.id) && !protectedBox(box)).map(box => box.id);
  const sections = [
    { title: '↑ 置顶', items: rows.filter(box => box.pinned) },
    { title: '▣ 永久保护', items: rows.filter(box => box.isPermanent && !box.pinned) },
    { title: '◷ 临时批次', items: rows.filter(box => !box.isPermanent && !box.pinned) },
  ];
  return <aside class="drawer" id="mailboxes" aria-label="邮箱库">
    <div class="drawer-actions"><button type="button" onClick={create}>+ 建箱</button><button type="button" class="danger" disabled={!removable.length} onClick={() => remove(removable)}>清理 {removable.length || ''}</button></div>
    <div class="drawer-actions">{controls}</div>
    <div class="drawer-scroll">
      {sections.filter(section => section.items.length).map(({ title, items }) => <section key={title}>
        <h2>{title} <span>{items.length}</span></h2>
        {items.map(box => <div class={'box-row' + (active === box.id ? ' chosen' : '')} key={box.id}>
            {protectedBox(box) ? <span class="lock" aria-label="受保护">{box.favorite ? '★' : '▣'}</span> :
              <input type="checkbox" checked={selected.has(box.id)} onChange={() => toggle(box.id)} aria-label={'勾选 ' + box.address}/>}
            <button type="button" class="box-link" title={box.address} onClick={() => select(box.id)} aria-pressed={active === box.id}>
              {box.address}{(box.groupName || box.note || box.tags.length > 0) && <small class="box-note">{[box.groupName, ...box.tags, box.note].filter(Boolean).join(' · ')}</small>}<Due box={box} now={now}/>
            </button>
            {!!box.unreadCount && <small class="count">{box.unreadCount}</small>}
        </div>)}
      </section>)}
    </div>
  </aside>;
}

export function CreateBoxes({ domains, initial, quota, defaultExpiry, close, created }: {
  domains: string[]; initial: number; quota: string; defaultExpiry: number; close: () => void; created: () => Promise<void>;
}) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [results, setResults] = useState<{ id: string; email: string }[]>();
  const [copied, setCopied] = useState(false);
  const [defaults] = useState(() => {
    try {
      const domain = localStorage.getItem('sumimail-create-domain');
      const expiry = localStorage.getItem('sumimail-create-expiry');
      return { domain: domain && domains.includes(domain) ? domain : domains[0], expiry: expiry && ['0', '3600000', '86400000', '604800000'].includes(expiry) ? expiry : String(defaultExpiry) };
    } catch { return { domain: domains[0], expiry: String(defaultExpiry) }; }
  });
  return <Modal title={initial > 1 ? '批量建箱' : '速建邮箱'} close={close}>
    {results ? <div class="form-pad"><p role="status">已创建 {results.length} 个邮箱{copied ? ' · ✓ 地址已复制' : ''}</p>
      <ul class="created-list">{results.map(row => <li key={row.id}><code>{row.email}</code></li>)}</ul>
      <div class="inline"><Copy value={results.map(row => row.email).join('\n')} label="复制全部纯文本"/>
        <Copy value={JSON.stringify({ emails: results }, null, 2)} label="复制 JSON（gmail-factory）"/><button type="button" class="primary" onClick={close}>完成</button></div>
    </div> : <form class="form-pad" onSubmit={async event => {
      event.preventDefault();
      const form = new FormData(event.currentTarget);
      const prefix = String(form.get('prefix')).trim();
      const count = Number(form.get('count'));
      if (!Number.isInteger(count) || count < 1 || count > 50) return;
      const domain = form.get('domain');
      const expiryTime = Number(form.get('expiry'));
      const emails = Array.from({ length: count }, (_, index) => ({
        name: prefix && count > 1 ? prefix + '-' + String(index + 1).padStart(2, '0') : prefix,
        domain, expiryTime,
      }));
      setError('');
      setBusy(true);
      try {
        const result = await api<{ emails: { id: string; email: string }[] }>('/v2/emails/batch', 'POST', { emails });
        try {
          localStorage.setItem('sumimail-create-domain', String(domain));
          localStorage.setItem('sumimail-create-expiry', String(expiryTime));
        } catch { /* This creation still completed. */ }
        setResults(result.emails);
        if (result.emails.length === 1) setCopied(await copyText(result.emails[0].email).then(() => true, () => false));
        await created();
      }
      catch (failure) { setError(errorText(failure)); }
      finally { setBusy(false); }
    }}>
      <label>邮箱前缀<input name="prefix" placeholder="留空则随机生成" maxLength={64} autoFocus/></label>
      <p class="muted">批量使用自定义前缀时，地址会追加 -01、-02 等序号。</p>
      <label>收件域名<select name="domain" defaultValue={defaults.domain} required>{domains.map(domain => <option key={domain}>{domain}</option>)}</select></label>
      <div class="form-columns">
        <label>有效期<select name="expiry" defaultValue={defaults.expiry}>
          <ExpiryOptions/>
        </select></label>
        <label>数量<input name="count" type="number" min={1} max={50} defaultValue={initial} required/></label>
      </div>
      <p class="muted">{quota}</p>
      {error && <p class="error" role="alert">{error}</p>}
      <footer class="inline end"><button type="button" onClick={close}>取消</button><button type="submit" class="primary" disabled={busy || !domains.length}>{busy ? '创建中…' : '创建邮箱'}</button></footer>
    </form>}
  </Modal>;
}
