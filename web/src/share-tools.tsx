import { api, segment } from './api';
import { Copy, copyText } from './ui';

export async function createShare(emailId: string, messageId?: string, expiresIn = 86_400_000, sleep = false) {
  const messagePath = messageId ? '/messages/' + segment(messageId) : '';
  const { token } = await api<{ token: string }>('/emails/' + segment(emailId) + messagePath + '/share', 'POST', { expiresIn, sleep });
  const url = new URL('/shared/' + (messageId ? 'message/' : '') + segment(token), location.origin).href;
  return { url, copied: await copyText(url).then(() => true, () => false) };
}

export interface MailboxShare { awakeUntil?: number; id: string; token: string; createdAt: string; expiresAt: string | null }

export async function listMailboxShares(emailId: string) {
  return api<{ shares: MailboxShare[] }>('/emails/' + segment(emailId) + '/share');
}

export async function revokeMailboxShare(emailId: string, shareId: string) {
  return api<{ success: boolean }>('/emails/' + segment(emailId) + '/share/' + segment(shareId), 'DELETE');
}

export function ShareResult({ url, copied }: Awaited<ReturnType<typeof createShare>>) {
  return <div class="share-result"><a href={url} target="_blank" rel="noopener noreferrer">{url}</a>
    <Copy value={url} label={copied ? '✓ 已复制' : '复制链接'}/></div>;
}
