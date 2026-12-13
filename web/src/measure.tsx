import { useLayoutEffect, useRef } from 'preact/hooks';

export function Measure({ safe, setHeight }: { safe: HTMLElement; setHeight: (height: number) => void }) {
  const measure = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const element = measure.current;
    if (!element) return;
    element.replaceChildren(...Array.from(safe.childNodes, node => node.cloneNode(true)));
    const update = () => setHeight(element.offsetHeight + 3);
    const observer = new ResizeObserver(update);
    observer.observe(element); update();
    return () => observer.disconnect();
  }, [safe, setHeight]);

  return <div ref={measure} class="frame-measure" aria-hidden="true"/>;
}
