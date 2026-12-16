import { useEffect, useState } from 'preact/hooks';
import { api, errorText, segment, type Mailbox } from './api';
import { ExpiryOptions, protectedBox } from './box-fields';
import { createShare, listMailboxShares, revokeMailboxShare, type MailboxShare } from './share-tools';
import { Copy } from './ui';

export function BoxScope({ box, clear, remove, busy, changed, replaced }: {
  box: Mailbox; clear: () => void; remove: () => void; busy: boolean; changed: () => Promise<void>;
  replaced: (id: string, address: string) => void;
}) {
  const [open, setOpen] = useState(false);
  const [loading, setLoading] = useState(false);
  const [shares, setShares] = useState<MailboxShare[]>([]);
  const [shareExpiry, setShareExpiry] = useState(7 * 86_400_000);
  const [error, setError] = useState('');
  const [pending, setPending] = useState(false);
  const [edit, setEdit] = useState(false);
  const [renew, setRenew] = useState(false);
  const [newAddress, setNewAddress] = useState('');
  const [notice, setNotice] = useState('');
  const { id, address } = box;
  const path = '/v2/emails/' + segment(id);
  useEffect(() => {
    if (!open) return;
    let active = true;
    setLoading(true);
    void listMailboxShares(id).then(result => { if (active) setShares(result.shares); })
      .catch(failure => { if (active) setError(errorText(failure)); }).finally(() => { if (active) setLoading(false); });
    return () => { active = false; };
  }, [id, open]);
  async function action(run: () => Promise<void>) {
    setPending(true); setError(''); setNotice('');
    try { await run(); } catch (failure) { setError(errorText(failure)); }
    finally { setPending(false); }
  }
  return <>
    <div class="scope"><button type="button" class="quiet" onClick={clear} title="取消邮箱筛选">{address} ×</button>
      <button type="button" aria-expanded={open} onClick={() => setOpen(!open)}>订阅链接</button>
      <button type="button" disabled={pending} aria-pressed={box.favorite} onClick={() => void action(async () => {
        await api(path, 'PATCH', { favorite: !box.favorite }); await changed();
      })}>★ 收藏</button>
      <button type="button" disabled={pending} aria-pressed={box.pinned} onClick={() => void action(async () => {
        await api(path, 'PATCH', { pinned: !box.pinned }); await changed();
      })}>置顶</button>
      <button type="button" onClick={() => setEdit(!edit)}>标签、分组与有效期</button>
      <button type="button" onClick={() => setRenew(!renew)}>换新邮箱</button>
      <button type="button" disabled={pending} class="danger" onClick={() => {
        if (window.confirm('将此邮箱所有收件移入回收站？')) void action(async () => {
          const { moved } = await api<{ moved: number }>(path + '/clear', 'POST');
          await changed(); setNotice('已移入回收站 ' + moved + ' 封。');
        });
      }}>清空收件箱</button>
      <button type="button" class="danger" disabled={busy} onClick={remove}>删除邮箱</button></div>
    {(box.note || box.groupName || box.tags.length > 0) && <p class="box-scope-note">{[box.groupName, ...box.tags, box.note].filter(Boolean).join(' · ')}</p>}
    {renew && <div class="scope-edit inline">
      <button type="button" disabled={pending} onClick={() => void replace(false)}>保留旧箱并建新箱</button>
      <button type="button" class="danger" disabled={pending || protectedBox(box)} onClick={() => {
        if (window.confirm('新邮箱建成后，永久删除旧邮箱及其邮件？')) void replace(true);
      }}>删旧换新</button>
    </div>}
    {newAddress && <div class="share-result"><code>{newAddress}</code><Copy value={newAddress} label="复制新邮箱"/></div>}
    {notice && <p class="box-scope-note" role="status">{notice}</p>}
    {edit && <form class="scope-edit stack" onSubmit={async event => {
      event.preventDefault(); const fields = new FormData(event.currentTarget); const expiry = fields.get('expiry');
      const tags = String(fields.get('tags')).split(/[,，]/).map(tag => tag.trim()).filter(Boolean);
      void action(async () => {
        await api(path, 'PATCH', { note: fields.get('note'), groupName: fields.get('groupName'), tags,
          ...(expiry ? { expiryTime: Number(expiry) } : {}) });
        await changed(); setEdit(false);
      });
    }}><label>用途备注<input name="note" defaultValue={box.note ?? ''} maxLength={300}/></label>
      <label>分组名称<input name="groupName" defaultValue={box.groupName} maxLength={48}/></label>
      <label>标签（逗号分隔，最多 8 个）<input name="tags" defaultValue={box.tags.join(', ')} maxLength={200}/></label>
      {!box.isPermanent && <label>延长有效期<select name="expiry" aria-label="延长有效期"><option value="">保留有效期</option><ExpiryOptions/></select></label>}
      <button type="submit" disabled={pending}>保存邮箱</button></form>}
    {open && <section class="scope-edit stack" aria-label="邮箱订阅链接">
      <p class="box-scope-note">订阅链接为只读：持有链接的人可以查看此邮箱的邮件及后续来信。请仅发给可信的人；可随时撤销。</p>
      <label>订阅模式<select value={shareExpiry} onChange={event => setShareExpiry(Number(event.currentTarget.value))}>
        <option value={86_400_000}>1 天</option><option value={7 * 86_400_000}>7 天</option>
        <option value={30 * 86_400_000}>30 天</option><option value={0}>永不过期（需手动撤销）</option>
        <option value={-1} disabled={shares.some(s => s.awakeUntil != null)}>☾ 七日休眠 · 长期链接</option>
      </select></label>
      {shareExpiry === -1 && <p>整个邮箱开放收信 7 天，随后拒收新邮件。持此链接可反复唤醒，每次 7 天。撤销后恢复常规收信。
        {!box.isPermanent && '需永久保留地址和历史邮件，创建时将转为永久邮箱。'}</p>}
      <button type="button" disabled={pending || loading || (shareExpiry === -1 && shares.some(s => s.awakeUntil != null))}
        onClick={() => void action(async () => {
          const sleep = shareExpiry === -1;
          if (sleep && !box.isPermanent) {
            if (!window.confirm('将 ' + address + ' 转为永久邮箱并创建休眠链接？撤销后仍为永久邮箱。')) return;
            await api(path, 'PATCH', { expiryTime: 0 });
            await changed();
          }
          const result = await createShare(id, undefined, sleep ? 0 : shareExpiry, sleep);
          setNotice(result.copied ? '订阅链接已创建并复制。' : '链接已创建，请手动复制。');
          setShares((await listMailboxShares(id)).shares);
        })}>创建并复制链接</button>
      {shares.map(item => <div class="share-result" key={item.id}>
        <a href={new URL('/shared/' + item.token, location.origin).href} target="_blank" rel="noopener noreferrer">{new URL('/shared/' + item.token, location.origin).href}</a>
        <Copy value={new URL('/shared/' + item.token, location.origin).href} label="复制"/>
        <span>{item.awakeUntil != null ? (item.awakeUntil <= Date.now() ? '☾ 已休眠' : '☀ 收信至 ' + new Date(item.awakeUntil).toLocaleString()) : item.expiresAt ? '到期：' + new Date(item.expiresAt).toLocaleDateString() : '永不过期'}</span>
        <button type="button" class="danger" disabled={pending} onClick={() => void action(async () => {
          if (item.awakeUntil != null && !window.confirm('撤销休眠链接并恢复常规收信？')) return;
          await revokeMailboxShare(id, item.id); setShares((await listMailboxShares(id)).shares);
        })}>撤销</button>
      </div>)}
    </section>}
    {error && <p class="notice error" role="alert">{error}</p>}
  </>;
  function replace(removeOld: boolean) {
    return action(async () => {
      const result = await api<{ id: string; email: string; removedOld: boolean }>(path + '/renew', 'POST', { removeOld });
      setNewAddress(result.email);
      setNotice(result.removedOld ? '旧邮箱已删除。' : '旧邮箱已保留。');
      if (result.removedOld) replaced(result.id, result.email);
      await changed();
    });
  }
}
