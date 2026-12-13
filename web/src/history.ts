import { useEffect, useRef, useState } from 'preact/hooks';
import { api, conditionalGet, errorText, segment, type Feed } from './api';

export function useHistory(path: string, cycle: number, forcedCycle: number, search: boolean) {
  const [view, setView] = useState<{ path: string; feed: Feed }>();
  const [problem, setProblem] = useState<{ path: string; text: string }>();
  const [loadingMore, setLoadingMore] = useState(false);
  const tag = useRef<{ path: string; value: string | null } | undefined>(undefined);
  const firstPage = useRef<{ path: string; cursor: string | null; generation: number } | undefined>(undefined);
  const refreshCycle = search ? forcedCycle : cycle;
  const pageRequest = useRef<AbortController | undefined>(undefined);
  const feed = view?.path === path ? view.feed : undefined;
  useEffect(() => () => { pageRequest.current?.abort(); }, [path]);
  useEffect(() => {
    if (!path) return;
    const request = new AbortController();
    const first = firstPage.current;
    const preserve = first?.path === path && first.generation === forcedCycle;
    void conditionalGet<Feed>(path, preserve && tag.current?.path === path ? tag.current.value : null, request.signal).then(result => {
      if (request.signal.aborted) return;
      setProblem(undefined);
      tag.current = { path, value: result.tag };
      if (!result.unchanged) {
        pageRequest.current?.abort();
        firstPage.current = { path, cursor: result.data.nextCursor, generation: forcedCycle };
        setView(previous => {
          if (preserve && first.cursor === result.data.nextCursor && previous?.path === path &&
              previous.feed.total === result.data.total && previous.feed.messages.length > result.data.messages.length) {
            return { path, feed: { ...result.data, nextCursor: previous.feed.nextCursor,
              messages: [...result.data.messages, ...previous.feed.messages.slice(result.data.messages.length)] } };
          }
          return { path, feed: result.data };
        });
      }
    }).catch(error => { if (!request.signal.aborted) setProblem({ path, text: errorText(error) }); });
    return () => request.abort();
  }, [path, refreshCycle, forcedCycle]);

  async function more() {
    if (!feed?.nextCursor || loadingMore) return;
    const request = new AbortController();
    pageRequest.current = request;
    setLoadingMore(true);
    try {
      const next = await api<Feed>(path + '&cursor=' + segment(feed.nextCursor), 'GET', undefined, request.signal);
      if (!request.signal.aborted) setView({ path, feed: { ...next, messages: [...feed.messages, ...next.messages] } });
    } catch (error) { if (!request.signal.aborted) setProblem({ path, text: errorText(error) }); }
    finally { setLoadingMore(false); }
  }
  function setRead(id: string, isRead: boolean) {
    setView(previous => previous && { ...previous, feed: { ...previous.feed,
      messages: previous.feed.messages.map(message => message.id === id ? { ...message, isRead } : message) } });
  }
  return { feed, setRead, loadingMore, more, error: problem?.path === path ? problem.text : '' };
}
