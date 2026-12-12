import { hmacHex } from '../crypto';

export interface WebhookMessage {
  emailId: string;
  messageId: string;
  fromAddress: string;
  subject: string;
  content: string;
  html: string;
  receivedAt: string;
  toAddress: string;
}

export function webhookUrl(input: unknown): URL | null {
  if (typeof input !== 'string' || input.length > 2048) return null;
  try {
    const url = new URL(input);
    const host = url.hostname.replace(/\.$/, '');
    if (url.protocol !== 'https:' || url.port || url.username || url.password || url.hash || url.hostname !== host ||
        !/^(?:[a-z0-9](?:[a-z0-9-]*[a-z0-9])?\.)+[a-z][a-z0-9-]+$/.test(host) ||
        /(?:^|\.)(?:localhost|local|internal|invalid|test|example|onion|arpa)$/.test(host)) return null;
    return url;
  } catch {
    return null;
  }
}

export async function deliverWebhook(input: string, message: WebhookMessage, secret?: string | null) {
  const url = webhookUrl(input);
  if (!url) return false;
  const body = JSON.stringify(message);
  const headers = new Headers({ 'Content-Type': 'application/json', 'X-Webhook-Event': 'new_message' });
  if (secret) headers.set('X-SumiMail-Signature', 'sha256=' + await hmacHex(secret, body));
  const response = await fetch(url, {
    method: 'POST', redirect: 'error',
    headers, body, signal: AbortSignal.timeout(5000),
  }).catch(() => null);
  await response?.body?.cancel().catch(() => {});
  return response?.ok ?? false;
}
