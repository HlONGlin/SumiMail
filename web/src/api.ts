export interface TurnstileConfig { enabled: boolean; siteKey: string }
export interface Profile {
  id: string; username: string; name: string; roles: { name: string }[];
}
export interface SiteNotice { siteNotice: string; adminContact: string }
export interface Account extends SiteNotice {
  authenticated: true; user: Profile; realtimeMode: 'do' | 'etag'; emailDomains: string; maxEmails: string; defaultExpiry: number;
  githubLinked: boolean; hasPassword: boolean; hasUsername: boolean;
}
export type Session = Account | (SiteNotice & { authenticated: false; turnstile: TurnstileConfig; oauth: { github: boolean }; allowPasswordSignup: boolean });
export interface Mailbox {
  id: string; address: string; createdAt: number; expiresAt: number;
  isPermanent: boolean; unreadCount: number; latestOtp: string | null; note: string | null;
  favorite: boolean; pinned: boolean; isEmpty: boolean; tags: string[]; groupName: string;
}
export interface FeedMessage {
  id: string; emailId: string; email: string; from: string | null; subject: string;
  receivedAt: number; otp: string | null; verifyLink: string | null; isRead: boolean;
}
export interface MailSummary {
  id: string; from_address: string | null; to_address: string | null; subject: string;
  received_at: number | string; sent_at: number | string;
}
export interface MailDetail extends MailSummary {
  otp: string | null; verifyLink: string | null; verifyLinks?: string[];
  content: string; html: string | null; attachments?: { filename: string | null; mimeType: string; size: number; downloadable?: boolean }[];
}
export interface Feed { messages: FeedMessage[]; nextCursor: string | null; total: number }
export interface SharedFeed { messages: MailSummary[]; nextCursor: string | null; total: number }
export interface SiteConfig extends SiteNotice {
  emailDomains: string; maxEmails: string; defaultRole: string; turnstile: TurnstileConfig; defaultExpiry: number; allowGithubSignup: boolean; allowPasswordSignup: boolean;
}
export interface ApiKey { id: string; name: string; enabled: boolean; expiresAt: string | null }
export interface Webhook { enabled: boolean; url: string }
export interface SecurityStats {
  scope: string; blocked: number; paths: Record<string, number>; rateLimited: Record<string, number>;
  spamBlocked: number;
}

export class ApiError extends Error {
  constructor(public status: number, message: string) { super(message); }
}

async function check(response: Response) {
  if (response.ok) return response;
  const body = await response.json().catch(() => null) as { error?: string } | null;
  if (response.status === 429) {
    const wait = response.headers.get('Retry-After');
    throw new ApiError(429, wait ? '请求过于频繁，请在 ' + wait + ' 秒后重试。' : '请求过于频繁，请稍后重试。');
  }
  throw new ApiError(response.status, body?.error || '请求失败（' + response.status + '）');
}

export async function api<T>(path: string, method = 'GET', data?: unknown, signal?: AbortSignal): Promise<T> {
  const response = await fetch('/api' + path, {
    method, signal, cache: 'no-store',
    headers: data === undefined ? undefined : { 'Content-Type': 'application/json' },
    body: data === undefined ? undefined : JSON.stringify(data),
  });
  return (await check(response)).json();
}

export async function conditionalGet<T>(path: string, tag: string | null, signal: AbortSignal) {
  const response = await fetch('/api' + path, {
    cache: 'no-store', signal, headers: tag ? { 'If-None-Match': tag } : undefined,
  });
  if (response.status === 304) return { tag, unchanged: true } as const;
  const data: T = await (await check(response)).json();
  return { tag: response.headers.get('ETag'), unchanged: false, data } as const;
}

export const errorText = (error: unknown) => error instanceof Error ? error.message : String(error);
export const segment = encodeURIComponent;
export const addressDomain = (address: string) => address.slice(address.lastIndexOf('@') + 1).toLowerCase();
export const mailPath = (email: string, message: string) => '/emails/' + segment(email) + '/' + segment(message);
