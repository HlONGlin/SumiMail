import { useState } from 'preact/hooks';
import { api, errorText, segment, type Mailbox } from './api';
import { ExpiryOptions } from './box-fields';
import { createShare, ShareResult } from './share-tools';

export function BoxScope({ box, clear, remove, busy, changed }: {
  box: Mailbox; clear: () => void; remove: () => void; busy: boolean; changed: () => Promise<void>;
}) {
  const [share, setShare] = useState<Awaited<ReturnType<typeof createShare>>>();
  const [error, setError] = useState('');
  const [pending, setPending] = useState(false);
  const [edit, setEdit] = useState(false);
  const { id, address } = box;
  return <>
    <div class="scope"><button type="button" class="quiet" onClick={clear} title="取消邮箱筛选">{address} ×</button>
      <button type="button" disabled={pending} onClick={async () => {
        setPending(true); setError('');
        try { setShare(await createShare(id)); }
        catch (failure) { setError(errorText(failure)); }
        finally { setPending(false); }
      }}>分享邮箱</button>
      <button type="button" onClick={() => setEdit(!edit)}>备注与有效期</button>
      <button type="button" class="danger" disabled={busy} onClick={remove}>删除邮箱</button></div>
    {box.note && <p class="box-scope-note">{box.note}</p>}
    {edit && <form class="scope-edit stack" onSubmit={async event => {
      event.preventDefault(); const fields = new FormData(event.currentTarget); const expiry = fields.get('expiry');
      setPending(true); setError('');
      try { await api('/v2/emails/' + segment(id), 'PATCH', { note: fields.get('note'), ...(expiry ? { expiryTime: Number(expiry) } : {}) }); await changed(); setEdit(false); }
      catch (failure) { setError(errorText(failure)); } finally { setPending(false); }
    }}><label>用途备注<input name="note" defaultValue={box.note ?? ''} maxLength={300}/></label>
      {!box.isPermanent && <label>延长有效期<select name="expiry" aria-label="延长有效期"><option value="">保留有效期</option><ExpiryOptions/></select></label>}
      <button type="submit" disabled={pending}>保存邮箱</button></form>}
    {share && <ShareResult {...share}/>}
    {error && <p class="notice error" role="alert">{error}</p>}
  </>;
}
