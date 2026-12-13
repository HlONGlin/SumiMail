import { useState } from 'preact/hooks';
import { api, errorText, segment, type Mailbox } from './api';
import { ExpiryOptions, protectedBox } from './box-fields';
import { createShare, ShareResult } from './share-tools';
import { Copy } from './ui';

export function BoxScope({ box, clear, remove, busy, changed, replaced }: {
  box: Mailbox; clear: () => void; remove: () => void; busy: boolean; changed: () => Promise<void>;
  replaced: (id: string, address: string) => void;
}) {
  const [share, setShare] = useState<Awaited<ReturnType<typeof createShare>>>();
  const [error, setError] = useState('');
  const [pending, setPending] = useState(false);
  const [edit, setEdit] = useState(false);
  const [renew, setRenew] = useState(false);
  const [newAddress, setNewAddress] = useState('');
  const [notice, setNotice] = useState('');
  const { id, address } = box;
  const path = '/v2/emails/' + segment(id);
  async function action(run: () => Promise<void>) {
    setPending(true); setError(''); setNotice('');
    try { await run(); } catch (failure) { setError(errorText(failure)); }
    finally { setPending(false); }
  }
  return <>
    <div class="scope"><button type="button" class="quiet" onClick={clear} title="取消邮箱筛选">{address} ×</button>
      <button type="button" disabled={pending} onClick={async () => {
        setPending(true); setError('');
        try { setShare(await createShare(id)); }
        catch (failure) { setError(errorText(failure)); }
        finally { setPending(false); }
      }}>分享邮箱</button>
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
    {share && <ShareResult {...share}/>}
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
