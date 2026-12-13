import { useState } from 'preact/hooks';
import { api, errorText } from './api';

export function ReaderFilters({ from, changed }: { from: string; changed: () => Promise<void> }) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const sender = (/<([^<>]+)>$/.exec(from.trim())?.[1] ?? from).trim().toLowerCase();
  const at = sender.lastIndexOf('@');
  if (at < 1) return null;
  async function block(matchType: 'sender' | 'domain', pattern: string) {
    if (busy || !window.confirm('拉黑 ' + pattern + ' 并将当前账号下匹配的旧信移入回收站？')) return;
    setBusy(true); setError('');
    try {
      await api('/v2/filters', 'POST', { action: 'block', matchType, pattern, trashExisting: true });
      await changed();
    } catch (failure) { setError(errorText(failure)); }
    finally { setBusy(false); }
  }
  return <>
    <button type="button" disabled={busy} onClick={() => void block('sender', sender)}>拉黑发件人</button>
    <button type="button" disabled={busy} onClick={() => void block('domain', sender.slice(at + 1))}>拉黑整域</button>
    {error && <span class="error" role="alert">{error}</span>}
  </>;
}
