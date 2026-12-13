import { useRef, useState } from 'preact/hooks';
import { addressDomain, type Mailbox } from './api';
import { inGroup, matchesBox, protectedBox } from './box-fields';
import { Due, isDue, useBoxFilters } from './box-filters';
import type { Selection } from './mailboxes';
import { Copy, formatTime, fullDate, Modal } from './ui';

export function Assets({ boxes, selected, toggle, selectMany, create, remove, extend, close, busy, notice, problem }: Selection & {
  boxes: Mailbox[]; selectMany: (ids: string[], checked: boolean) => void; create: () => void; remove: (ids: string[], only?: 'empty' | 'due') => void; extend: (ids: string[], ms: number) => void; close: () => void;
  busy: boolean; notice: string; problem: string;
}) {
  const [query, setQuery] = useState('');
  const [group, setGroup] = useState('');
  const domains = [...new Set(boxes.map(box => addressDomain(box.address)))].sort();
  const { rows, controls, now } = useBoxFilters(boxes.filter(box => matchesBox(box, query.trim().toLowerCase()) && inGroup(box, group)));
  const selectable = rows.map(box => box.id);
  const anchor = useRef('');
  const chosen = rows.filter(box => selected.has(box.id));
  const hidden = selected.size - chosen.length;
  const empty = rows.filter(box => box.isEmpty && !protectedBox(box)).map(box => box.id);
  const due = rows.filter(box => isDue(box, now) && !protectedBox(box)).map(box => box.id);
  const temporary = chosen.filter(box => !box.isPermanent).map(box => box.id);
  const removable = chosen.filter(box => !protectedBox(box)).map(box => box.id);
  const all = chosen.length > 0 && chosen.length === rows.length;
  function check(id: string, shift: boolean) {
    const start = selectable.indexOf(anchor.current);
    const end = selectable.indexOf(id);
    anchor.current = id;
    if (!shift || start < 0) return toggle(id);
    selectMany(selectable.slice(Math.min(start, end), Math.max(start, end) + 1), !selected.has(id));
  }
  return <Modal title="邮箱资产表" size="full" close={close}>
    <div class="asset-tools">
      <input type="search" placeholder="邮箱、备注、标签或验证码" aria-label="搜索资产" value={query} onInput={event => setQuery(event.currentTarget.value)} autoFocus/>
      <select aria-label="筛选资产" value={group} onChange={event => setGroup(event.currentTarget.value)}>
        <option value="">所有域名</option><option value="permanent">永久保护</option>
        {domains.map(domain => <option key={domain}>{domain}</option>)}
      </select>
      {controls}
      <button type="button" class="primary" disabled={busy} onClick={create}>+ 批量建箱</button>
    </div>
    <div class="asset-tools asset-actions">
      <strong aria-live="polite">当前已选 {chosen.length} / {rows.length}</strong>
      {hidden > 0 && <span class="muted">另有 {hidden} 个已选未显示，不参与操作</span>}
      {selected.size > 0 && <button type="button" disabled={busy} onClick={() => { anchor.current = ''; selectMany([...selected], false); }}>清空所有勾选</button>}
      {!chosen.length ? <>
        <small class="muted range-tip">Shift + 勾选可连续选择</small>
        <div class="grow"/>
        <button type="button" class="danger" disabled={busy || !empty.length} onClick={() => remove(empty, 'empty')}>清理当前空箱 ({empty.length})</button>
        <button type="button" class="danger" disabled={busy || !due.length} onClick={() => remove(due, 'due')}>清理当前临期箱 ({due.length})</button>
      </> : <>
        <Copy value={chosen.map(box => box.address).join('\n')} label="复制地址" title="按表格顺序，每行一个地址"/>
        <Copy value={JSON.stringify({ emails: chosen.map(box => ({ id: box.id, email: box.address })) }, null, 2)} label="复制所选 JSON"/>
        <button type="button" disabled={busy || !temporary.length} onClick={() => extend(temporary, 86_400_000)}>续期 24h</button>
        <button type="button" disabled={busy || !temporary.length} onClick={() => extend(temporary, 0)}>转永久</button>
        <button type="button" class="danger" disabled={busy || !removable.length} onClick={() => remove(removable)}>批量删除 ({removable.length})</button>
      </>}
    </div>
    {(problem || notice) && <p class={'notice' + (problem ? ' error' : '')} role={problem ? 'alert' : 'status'}>{problem || notice}</p>}
    <div class="table-scroll"><table>
      <thead><tr><th scope="col"><input type="checkbox" aria-label="全选筛选结果" disabled={busy || !selectable.length} checked={all} ref={el => { if (el) el.indeterminate = !all && !!chosen.length; }} onChange={event => { anchor.current = ''; selectMany(selectable, event.currentTarget.checked); }}/></th>
        <th scope="col">邮箱地址</th><th scope="col">用途备注</th><th scope="col">域名</th><th scope="col">到期</th><th scope="col">未读</th><th scope="col">最近验证码</th></tr></thead>
      <tbody>{rows.map(box => <tr key={box.id} class={selected.has(box.id) ? 'chosen' : ''}>
        <td><input type="checkbox" aria-label={'勾选 ' + box.address} checked={selected.has(box.id)} disabled={busy} onClick={event => check(box.id, event.shiftKey)}/></td>
        <td><Copy value={box.address} label={(box.pinned ? '↑ ' : '') + (box.favorite ? '★ ' : '') + box.address} className="table-address" title="复制邮箱地址"/></td>
        <td class="muted">{[box.groupName, ...box.tags, box.note].filter(Boolean).join(' · ') || '—'}</td><td class="muted">{addressDomain(box.address)}</td>
        <td>{box.isPermanent ? <span class="accent">▣ 永久保护</span> : formatTime(box.expiresAt, fullDate)} <Due box={box} now={now}/></td>
        <td>{box.unreadCount}</td><td>{box.latestOtp ? <Copy className="otp-chip" value={box.latestOtp} label={box.latestOtp}/> : '—'}</td>
      </tr>)}</tbody>
    </table>{!rows.length && <p class="empty">找不到匹配的邮箱。</p>}</div>
  </Modal>;
}
