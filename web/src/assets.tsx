import { useState } from 'preact/hooks';
import { addressDomain, type Mailbox } from './api';
import { inGroup, matchesBox, protectedBox } from './box-fields';
import { Due, isDue, useBoxFilters } from './box-filters';
import type { Selection } from './mailboxes';
import { Copy, formatTime, fullDate, Modal } from './ui';

export function Assets({ boxes, selected, toggle, selectMany, create, remove, extend, close, busy, notice, problem }: Selection & {
  boxes: Mailbox[]; selectMany: (ids: string[], checked: boolean) => void; create: () => void; remove: (ids?: string[], only?: 'empty' | 'due') => void; extend: (ms: number) => void; close: () => void;
  busy: boolean; notice: string; problem: string;
}) {
  const [query, setQuery] = useState('');
  const [group, setGroup] = useState('');
  const domains = [...new Set(boxes.map(box => addressDomain(box.address)))].sort();
  const { rows, controls, now } = useBoxFilters(boxes.filter(box => matchesBox(box, query.trim().toLowerCase()) && inGroup(box, group)));
  const selectable = rows.map(box => box.id);
  const empty = boxes.filter(box => box.isEmpty && !protectedBox(box)).map(box => box.id);
  const due = boxes.filter(box => isDue(box, now) && !protectedBox(box)).map(box => box.id);
  const canDelete = boxes.some(box => selected.has(box.id) && !protectedBox(box));
  const all = selectable.length > 0 && selectable.every(id => selected.has(id));
  const exported = boxes.filter(box => selected.has(box.id)).map(box => ({ id: box.id, email: box.address }));
  return <Modal title="邮箱资产表" size="full" close={close}>
    <div class="asset-tools">
      <input type="search" placeholder="搜索邮箱或验证码" aria-label="搜索资产" value={query} onInput={event => setQuery(event.currentTarget.value)} autoFocus/>
      <select aria-label="筛选资产" value={group} onChange={event => setGroup(event.currentTarget.value)}>
        <option value="">所有域名</option><option value="permanent">永久保护</option>
        {domains.map(domain => <option key={domain}>{domain}</option>)}
      </select>
      {controls}
      <span class="muted">{rows.length} 个邮箱 · 已选 {selected.size}</span>
      <div class="grow"/>
      {exported.length > 0 && <Copy value={JSON.stringify({ emails: exported }, null, 2)} label="复制所选 JSON"/>}
      <button type="button" class="danger" disabled={!canDelete || busy} onClick={() => remove()}>批量删除</button>
      <button type="button" class="danger" disabled={busy || !empty.length} onClick={() => remove(empty, 'empty')}>清理全部空箱</button>
      <button type="button" class="danger" disabled={busy || !due.length} onClick={() => remove(due, 'due')}>清理临期箱</button>
      <button type="button" disabled={busy || !selected.size} onClick={() => extend(86_400_000)}>续期 24h</button>
      <button type="button" disabled={busy || !selected.size} onClick={() => extend(0)}>转永久</button>
      <button type="button" class="primary" disabled={busy} onClick={create}>+ 批量建箱</button>
    </div>
    {(problem || notice) && <p class={'notice' + (problem ? ' error' : '')} role={problem ? 'alert' : 'status'}>{problem || notice}</p>}
    <div class="table-scroll"><table>
      <thead><tr><th scope="col"><input type="checkbox" aria-label="全选筛选结果" disabled={!selectable.length} checked={all} onChange={event => selectMany(selectable, event.currentTarget.checked)}/></th>
        <th scope="col">邮箱地址</th><th scope="col">用途备注</th><th scope="col">域名</th><th scope="col">到期</th><th scope="col">未读</th><th scope="col">最近验证码</th></tr></thead>
      <tbody>{rows.map(box => <tr key={box.id}>
        <td><input type="checkbox" aria-label={'勾选 ' + box.address} checked={selected.has(box.id)} onChange={() => toggle(box.id)}/></td>
        <td><Copy value={box.address} label={(box.pinned ? '↑ ' : '') + (box.favorite ? '★ ' : '') + box.address} className="table-address" title="复制邮箱地址"/></td>
        <td class="muted">{[box.groupName, ...box.tags, box.note].filter(Boolean).join(' · ') || '—'}</td><td class="muted">{addressDomain(box.address)}</td>
        <td>{box.isPermanent ? <span class="accent">▣ 永久保护</span> : formatTime(box.expiresAt, fullDate)} <Due box={box} now={now}/></td>
        <td>{box.unreadCount}</td><td>{box.latestOtp ? <Copy className="otp-chip" value={box.latestOtp} label={box.latestOtp}/> : '—'}</td>
      </tr>)}</tbody>
    </table>{!rows.length && <p class="empty">找不到匹配的邮箱。</p>}</div>
  </Modal>;
}
