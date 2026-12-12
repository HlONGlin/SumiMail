import { useState } from 'preact/hooks';
import { addressDomain, api, errorText, type Mailbox } from './api';
import { copyText, Copy, formatTime, fullDate, Modal } from './ui';

export const matchesBox = (box: Mailbox, query: string) => ([box.address, box.note, box.latestOtp].join(' ')).toLowerCase().includes(query);
export const inGroup = (box: Mailbox, group: string) => !group || (group === 'permanent' ? box.isPermanent : addressDomain(box.address) === group);

type Selection = { selected: Set<string>; toggle: (id: string) => void };

export function Drawer({ boxes, active, select, selected, toggle, create, remove }: Selection & {
  boxes: Mailbox[]; active: string; select: (id: string) => void; create: () => void; remove: () => void;
}) {
  return <aside class="drawer" id="mailboxes" aria-label="邮箱库">
    <div class="drawer-actions"><button type="button" onClick={create}>+ 建箱</button><button type="button" class="danger" disabled={!selected.size} onClick={remove}>清理 {selected.size || ''}</button></div>
    <div class="drawer-scroll">
      {[true, false].map(permanent => {
        const rows = boxes.filter(box => box.isPermanent === permanent);
        return <section key={String(permanent)}>
          <h2>{permanent ? '▣ 永久保护' : '◷ 临时批次'} <span>{rows.length}</span></h2>
          {rows.map(box => <div class={'box-row' + (active === box.id ? ' chosen' : '')} key={box.id}>
            {permanent ? <span class="lock" title="永久保护" aria-label="永久保护">▣</span> :
              <input type="checkbox" checked={selected.has(box.id)} onChange={() => toggle(box.id)} aria-label={'勾选 ' + box.address}/>}
            <button type="button" class="box-link" title={box.address} onClick={() => select(box.id)} aria-pressed={active === box.id}>{box.address}{box.note && <small class="box-note">{box.note}</small>}</button>
            {!!box.unreadCount && <small class="count">{box.unreadCount}</small>}
          </div>)}
        </section>;
      })}
    </div>
  </aside>;
}

export function Assets({ boxes, selected, toggle, selectMany, create, remove, close, busy, notice, problem }: Selection & {
  boxes: Mailbox[]; selectMany: (ids: string[], checked: boolean) => void; create: () => void; remove: () => void; close: () => void;
  busy: boolean; notice: string; problem: string;
}) {
  const [query, setQuery] = useState('');
  const [group, setGroup] = useState('');
  const domains = [...new Set(boxes.map(box => addressDomain(box.address)))].sort();
  const rows = boxes.filter(box => matchesBox(box, query.trim().toLowerCase()) && inGroup(box, group));
  const selectable = rows.filter(box => !box.isPermanent).map(box => box.id);
  const all = selectable.length > 0 && selectable.every(id => selected.has(id));
  const exported = boxes.filter(box => selected.has(box.id)).map(box => ({ id: box.id, email: box.address }));
  return <Modal title="邮箱资产表" size="full" close={close}>
    <div class="asset-tools">
      <input type="search" placeholder="搜索邮箱或验证码" aria-label="搜索资产" value={query} onInput={event => setQuery(event.currentTarget.value)} autoFocus/>
      <select aria-label="筛选资产" value={group} onChange={event => setGroup(event.currentTarget.value)}>
        <option value="">所有域名</option><option value="permanent">永久保护</option>
        {domains.map(domain => <option key={domain}>{domain}</option>)}
      </select>
      <span class="muted">{rows.length} 个邮箱 · 已选 {selected.size}</span>
      <div class="grow"/>
      {exported.length > 0 && <Copy value={JSON.stringify({ emails: exported }, null, 2)} label="复制所选 JSON"/>}
      <button type="button" class="danger" disabled={!selected.size || busy} onClick={remove}>批量删除</button>
      <button type="button" class="primary" disabled={busy} onClick={create}>+ 批量建箱</button>
    </div>
    {(problem || notice) && <p class={'notice' + (problem ? ' error' : '')} role={problem ? 'alert' : 'status'}>{problem || notice}</p>}
    <div class="table-scroll"><table>
      <thead><tr><th scope="col"><input type="checkbox" aria-label="全选可删除邮箱" disabled={!selectable.length} checked={all} onChange={event => selectMany(selectable, event.currentTarget.checked)}/></th>
        <th scope="col">邮箱地址</th><th scope="col">用途备注</th><th scope="col">域名</th><th scope="col">到期</th><th scope="col">未读</th><th scope="col">最近验证码</th></tr></thead>
      <tbody>{rows.map(box => <tr key={box.id}>
        <td><input type="checkbox" aria-label={'勾选 ' + box.address} disabled={box.isPermanent} checked={selected.has(box.id)} onChange={() => toggle(box.id)}/></td>
        <td><Copy value={box.address} label={box.address} className="table-address" title="复制邮箱地址"/></td>
        <td class="muted">{box.note || '—'}</td><td class="muted">{addressDomain(box.address)}</td>
        <td>{box.isPermanent ? <span class="accent">▣ 永久保护</span> : formatTime(box.expiresAt, fullDate)}</td>
        <td>{box.unreadCount}</td><td>{box.latestOtp ? <Copy className="otp-chip" value={box.latestOtp} label={box.latestOtp}/> : '—'}</td>
      </tr>)}</tbody>
    </table>{!rows.length && <p class="empty">找不到匹配的邮箱。</p>}</div>
  </Modal>;
}

export function ExpiryOptions() {
  return <><option value="3600000">1 小时</option><option value="86400000">1 天</option><option value="604800000">7 天</option><option value="0">永久</option></>;
}

export function CreateBoxes({ domains, initial, quota, defaultExpiry, close, created }: {
  domains: string[]; initial: number; quota: string; defaultExpiry: number; close: () => void; created: () => Promise<void>;
}) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [results, setResults] = useState<{ id: string; email: string }[]>();
  const [copied, setCopied] = useState(false);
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
        setResults(result.emails);
        if (result.emails.length === 1) setCopied(await copyText(result.emails[0].email).then(() => true, () => false));
        await created();
      }
      catch (failure) { setError(errorText(failure)); }
      finally { setBusy(false); }
    }}>
      <label>邮箱前缀<input name="prefix" placeholder="留空则随机生成" maxLength={64} autoFocus/></label>
      <p class="muted">批量使用自定义前缀时，地址会追加 -01、-02 等序号。</p>
      <label>收件域名<select name="domain" required>{domains.map(domain => <option key={domain}>{domain}</option>)}</select></label>
      <div class="form-columns">
        <label>有效期<select name="expiry" defaultValue={String(defaultExpiry)}>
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
