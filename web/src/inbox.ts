import { useCallback, useEffect, useRef, useState } from 'preact/hooks';
import { desktopEnabled, soundKey } from './desktop-preference';
import { api, ApiError, conditionalGet, errorText, type Feed, type Mailbox } from './api';

const feedPath = '/v2/feed?limit=100';
const boxesPath = '/v2/mailboxes';
const pollEvery = 8_000;

export function useInbox(mode: 'do' | 'etag', expired: () => void, enabled: boolean) {
  const [boxes, setBoxes] = useState<Mailbox[]>([]);
  const [feed, setFeed] = useState<Feed>();
  const [cycle, setCycle] = useState(0);
  const [forcedCycle, setForcedCycle] = useState(0);
  const latest = useRef<{ at: number; ids: Set<string> } | undefined>(undefined);
  const [error, setError] = useState('');
  const [status, setStatus] = useState('连接中');
  const [connected, setConnected] = useState(false);
  const [loadingMore, setLoadingMore] = useState(false);
  const current = useRef<AbortController | undefined>(undefined);
  const pageRequest = useRef<AbortController | undefined>(undefined);
  const tags = useRef({ feed: null as string | null, boxes: null as string | null });
  const firstCursor = useRef<string | null>(null);

  const refresh = useCallback(async (force = false) => {
    if (!enabled || (current.current && !force)) return;
    current.current?.abort();
    const request = new AbortController();
    current.current = request;
    try {
      const [mail, index] = await Promise.all([
        conditionalGet<Feed>(feedPath, force ? null : tags.current.feed, request.signal),
        conditionalGet<{ mailboxes: Mailbox[] }>(boxesPath, force ? null : tags.current.boxes, request.signal),
      ]);
      if (request.signal.aborted) return;
      tags.current = { feed: mail.tag, boxes: index.tag };
      if (!index.unchanged) setBoxes(index.data.mailboxes);
      if (!mail.unchanged) {
        const previous = latest.current;
        const at = Math.max(previous?.at ?? 0, mail.data.messages[0]?.receivedAt ?? 0);
        const ids = previous?.at === at ? previous.ids : new Set<string>();
        const desktop = desktopEnabled(), sound = desktopEnabled(soundKey);
        if (previous && (desktop || sound)) {
          const arrivals = mail.data.messages.filter(message => message.receivedAt >= previous.at && !previous.ids.has(message.id) && !message.isRead);
          if (arrivals.length && desktop) void import('./desktop').then(module => module.notifyNewMail(arrivals)).catch(() => {});
          if (arrivals.length && sound) void import('./mail-sound').then(module => module.playMailSound()).catch(() => {});
        }
        for (const message of mail.data.messages) { if (message.receivedAt === at) ids.add(message.id); }
        latest.current = { at, ids };
        const preserve = !force && mail.data.nextCursor !== null && mail.data.nextCursor === firstCursor.current;
        firstCursor.current = mail.data.nextCursor;
        if (!preserve) pageRequest.current?.abort();
        setFeed(previous => preserve && previous?.total === mail.data.total && previous.messages.length > mail.data.messages.length
          ? { ...mail.data, messages: [...mail.data.messages, ...previous.messages.slice(mail.data.messages.length)], nextCursor: previous.nextCursor }
          : mail.data);
      }
      setCycle(value => value + 1);
      if (force) setForcedCycle(value => value + 1);
      setError('');
      setStatus(mail.unchanged && index.unchanged ? 'ETag 304' : 'ETag 同步');
    } catch (failure) {
      if (request.signal.aborted) return;
      if (failure instanceof ApiError && failure.status === 401) expired();
      else { setError(errorText(failure)); setStatus('同步待重试'); }
    } finally {
      if (current.current === request) current.current = undefined;
    }
  }, [expired, enabled]);

  useEffect(() => {
    if (!enabled) return;
    let done = false;
    let socket: WebSocket | undefined;
    let poll: number | undefined;
    let reconnect: number | undefined;
    let retry = pollEvery;
    let arrived: number | undefined;
    const stopPoll = () => { clearTimeout(poll); poll = undefined; };
    function schedulePoll() {
      stopPoll();
      if (done || document.hidden || socket?.readyState === WebSocket.OPEN) return;
      poll = window.setTimeout(async () => { await refresh(); schedulePoll(); }, pollEvery);
    }
    function openSocket() {
      if (done || socket || mode !== 'do' || document.hidden) return;
      const url = new URL('/api/v2/ws', location.href);
      url.protocol = location.protocol === 'https:' ? 'wss:' : 'ws:';
      const active = new WebSocket(url);
      socket = active;
      active.onopen = () => {
        if (done) return;
        retry = pollEvery;
        setConnected(true);
        stopPoll();
        void refresh(true);
      };
      active.onmessage = event => {
        if (done || arrived !== undefined || typeof event.data !== 'string') return;
        arrived = window.setTimeout(() => { arrived = undefined; void refresh(true); }, 210);
      };
      active.onclose = () => {
        if (done) return;
        socket = undefined;
        setConnected(false);
        if (!document.hidden) void refresh();
        schedulePoll();
        reconnect = window.setTimeout(openSocket, retry);
        retry = Math.min(retry * 2, 60_000);
      };
    }
    function visibility() {
      if (document.hidden) { stopPoll(); return; }
      clearTimeout(reconnect);
      void refresh();
      openSocket();
      schedulePoll();
    }
    void refresh();
    openSocket();
    schedulePoll();
    document.addEventListener('visibilitychange', visibility);
    return () => {
      done = true;
      stopPoll();
      clearTimeout(reconnect);
      clearTimeout(arrived);
      socket?.close();
      current.current?.abort();
      pageRequest.current?.abort();
      document.removeEventListener('visibilitychange', visibility);
    };
  }, [enabled, mode, refresh]);

  useEffect(() => {
    if (!enabled || !desktopEnabled(soundKey)) return;
    const activate = () => { void import('./mail-sound').then(module => module.prepareSound()).catch(() => {}); };
    window.addEventListener('click', activate, { once: true });
    return () => window.removeEventListener('click', activate);
  }, [enabled]);

  useEffect(() => {
    const now = Date.now();
    const next = Math.min(...boxes.filter(box => !box.isPermanent && box.expiresAt > now).map(box => box.expiresAt));
    if (next - now > 2_147_483_647) return;
    const timeout = window.setTimeout(() => { if (!document.hidden) void refresh(); }, next - now + 10);
    return () => clearTimeout(timeout);
  }, [boxes, refresh]);

  async function more() {
    const cursor = feed?.nextCursor;
    if (!cursor || pageRequest.current) return;
    const request = new AbortController();
    pageRequest.current = request;
    setLoadingMore(true);
    try {
      const result = await api<Feed>(feedPath + '&cursor=' + encodeURIComponent(cursor), 'GET', undefined, request.signal);
      if (!request.signal.aborted) setFeed(previous => {
        if (!previous || previous.nextCursor !== cursor) return previous;
        const ids = new Set(previous.messages.map(message => message.id));
        return { ...result, messages: [...previous.messages, ...result.messages.filter(message => !ids.has(message.id))] };
      });
    } catch (failure) {
      if (!request.signal.aborted) setError(errorText(failure));
    } finally {
      pageRequest.current = undefined;
      setLoadingMore(false);
    }
  }

  function removeFromView(ids: string[]) {
    const removed = new Set(ids);
    setBoxes(previous => previous.filter(box => !removed.has(box.id)));
    setFeed(previous => previous && { ...previous, messages: previous.messages.filter(message => !removed.has(message.emailId)) });
  }

  function setRead(id: string, isRead: boolean) {
    setFeed(previous => previous && { ...previous, messages: previous.messages.map(message => message.id === id ? { ...message, isRead } : message) });
  }

  return { boxes, feed, cycle, forcedCycle, error, status: connected ? 'DO 休眠' : status, loadingMore, more, refresh, removeFromView, setRead };
}
