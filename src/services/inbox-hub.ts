import { DurableObject } from 'cloudflare:workers';
import type { Env } from '../types';

interface InboxEvent { emailId: string; messageId: string; receivedAt: number; hasOtp: boolean }
interface Waiter { resolve: (found: boolean) => void; after: number }
interface SocketAuth { expiresAt: number; digest: string | null }
const MAX_CONNECTIONS = 32;
const MAX_WAITERS = 64;

export class InboxHub extends DurableObject<Env> {
  private waiters = new Map<string, Set<Waiter>>();
  private pending = 0;

  async announce(event: InboxEvent) {
    if (event.hasOtp) {
      await this.ctx.storage.transaction(async tx => {
        const key = 'otp:' + event.emailId;
        const previous = await tx.get<number>(key);
        if (previous === undefined || previous < event.receivedAt) await tx.put(key, event.receivedAt);
      });
      for (const waiter of this.waiters.get(event.emailId) ?? []) {
        if (event.receivedAt > waiter.after) waiter.resolve(true);
      }
    }
    this.broadcast(JSON.stringify({ type: 'message', ...event }));
  }

  messagesChanged() {
    this.broadcast('{"type":"messages-changed"}');
    return Promise.resolve();
  }

  private broadcast(packet: string) {
    for (const socket of this.ctx.getWebSockets()) {
      const auth = socket.deserializeAttachment() as SocketAuth | null;
      try {
        if (auth && auth.expiresAt > Date.now()) socket.send(packet);
        else socket.close(1008, 'Session expired');
      } catch {
        // The client may have disconnected while the new message was being stored.
      }
    }
  }

  async wait(emailId: string, after: number, timeout: number): Promise<boolean> {
    if (this.pending >= MAX_WAITERS) return false;
    const key = 'otp:' + emailId;
    const waiters = this.waiters.get(emailId) ?? new Set<Waiter>();
    this.waiters.set(emailId, waiters);
    this.pending++;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let waiter: Waiter | undefined;
    try {
      return await new Promise<boolean>((resolve, reject) => {
        waiter = { after, resolve };
        waiters.add(waiter);
        timer = setTimeout(() => resolve(false), timeout);
        this.ctx.storage.get<number>(key).then(at => {
          if (at !== undefined && at > after) resolve(true);
        }, reject);
      });
    } finally {
      this.pending--;
      if (timer !== undefined) clearTimeout(timer);
      if (waiter) waiters.delete(waiter);
      if (!waiters.size) this.waiters.delete(emailId);
    }
  }

  async forget(ids: string[]) {
    await this.ctx.storage.delete(ids.map(id => 'otp:' + id));
    for (const id of ids) for (const waiter of this.waiters.get(id) ?? []) waiter.resolve(false);
  }

  async closeCredentials(includeKeys: boolean) {
    for (const socket of this.ctx.getWebSockets()) {
      const auth = socket.deserializeAttachment() as SocketAuth | null;
      if (includeKeys || !auth?.digest) socket.close(1008, 'Account access changed');
    }
    for (const group of this.waiters.values()) for (const waiter of group) waiter.resolve(false);
  }

  async closeApiKey(digest: string) {
    for (const socket of this.ctx.getWebSockets()) {
      const auth = socket.deserializeAttachment() as SocketAuth | null;
      if (auth?.digest === digest) socket.close(1008, 'API key revoked');
    }
  }

  async fetch(request: Request): Promise<Response> {
    if (request.headers.get('Upgrade')?.toLowerCase() !== 'websocket') return new Response(null, { status: 404 });
    const expiresAt = Number(request.headers.get('X-SumiMail-Expires'));
    if (!Number.isSafeInteger(expiresAt) || expiresAt <= Date.now()) return new Response(null, { status: 401 });
    if (this.ctx.getWebSockets().length >= MAX_CONNECTIONS) {
      return Response.json({ error: 'Too many WebSocket connections' }, { status: 429, headers: { 'Retry-After': '30' } });
    }
    const { 0: client, 1: server } = new WebSocketPair();
    server.serializeAttachment({ expiresAt, digest: request.headers.get('X-SumiMail-Key-Digest') } satisfies SocketAuth);
    this.ctx.acceptWebSocket(server);
    return new Response(null, { status: 101, webSocket: client });
  }

  webSocketMessage(socket: WebSocket, message: string | ArrayBuffer) {
    const auth = socket.deserializeAttachment() as SocketAuth | null;
    if (!auth || auth.expiresAt <= Date.now()) return socket.close(1008, 'Session expired');
    if (message === 'ping') socket.send('pong');
    else socket.close(1003, 'Unsupported message');
  }
}

export function inboxHub(env: Env, userId: string) {
  if (env.REALTIME_MODE === 'do' && env.INBOX_HUB) return env.INBOX_HUB.getByName(userId);
}
