import type { ComponentType } from 'preact';
import { useEffect, useState } from 'preact/hooks';

export function lazyPanel<Props extends object>(load: () => Promise<ComponentType<Props>>) {
  let pending: Promise<ComponentType<Props>> | undefined;
  let loaded: ComponentType<Props> | undefined;
  return (props: Props) => {
    const [, renderLoaded] = useState(false);
    const [failed, setFailed] = useState(false);
    useEffect(() => {
      if (loaded) return;
      let mounted = true;
      pending ??= load().then(component => { loaded = component; return component; });
      void pending.then(() => { if (mounted) renderLoaded(true); }, () => { if (mounted) setFailed(true); });
      return () => { mounted = false; };
    }, []);
    if (loaded) {
      const Panel = loaded;
      return <Panel {...props}/>;
    }
    if (failed) return <div class="load-panel" role="alert">页面加载失败。<button type="button" onClick={() => location.reload()}>重新加载</button></div>;
    return <p class="load-panel" role="status">加载中…</p>;
  };
}
