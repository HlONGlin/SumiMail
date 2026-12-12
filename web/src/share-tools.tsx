import { api, segment } from './api';
import { Copy, copyText } from './ui';

export async function createShare(emailId: string, messageId?: string) {
  const messagePath = messageId ? '/messages/' + segment(messageId) : '';
  const { token } = await api<{ token: string }>('/emails/' + segment(emailId) + messagePath + '/share', 'POST', { expiresIn: 86_400_000 });
  const url = new URL('/shared/' + (messageId ? 'message/' : '') + segment(token), location.origin).href;
  return { url, copied: await copyText(url).then(() => true, () => false) };
}

export function ShareResult({ url, copied }: Awaited<ReturnType<typeof createShare>>) {
  return <div class="share-result"><a href={url} target="_blank" rel="noopener noreferrer">{url}</a>
    <Copy value={url} label={copied ? '✓ 已复制 · 1 天有效' : '复制链接 · 1 天有效'}/></div>;
}
