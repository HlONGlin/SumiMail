import { useLayoutEffect, useMemo, useRef, useState } from 'preact/hooks';
import { mailFrame, safeMailHtml } from './mail-html';

export function HtmlBody({ html, mode }: { html: string; mode: 'plain' | 'html' }) {
  const [paper, setPaper] = useState(false);
  const [expanded, setExpanded] = useState(false);
  const [height, setHeight] = useState(320);
  const measure = useRef<HTMLDivElement>(null);
  const safe = useMemo(() => safeMailHtml(html), [html]);
  const safeFrame = useMemo(() => mode === 'html' ? mailFrame(safe.innerHTML, paper) : '', [mode, safe, paper]);

  useLayoutEffect(() => {
    const element = measure.current;
    if (!expanded || mode !== 'html' || !element) return;
    element.replaceChildren(...Array.from(safe.childNodes, node => node.cloneNode(true)));
    const update = () => setHeight(element.offsetHeight + 3);
    const observer = new ResizeObserver(update);
    observer.observe(element); update();
    return () => observer.disconnect();
  }, [expanded, mode, safe]);

  if (mode === 'plain') return <div class="letter-body">{safe.textContent || '此邮件没有正文。'}</div>;

  return <>
    <div class="inline">
      <button type="button" aria-pressed={expanded} onClick={() => setExpanded(!expanded)}>{expanded ? '收起高度' : '展开完整高度'}</button>
      <button type="button" aria-pressed={paper} onClick={() => setPaper(!paper)}>切换纸色底</button>
    </div>
    <div class="frame-wrap">
      {expanded && <div ref={measure} class="frame-measure" aria-hidden="true"/>}
      <iframe class="mail-frame" style={expanded ? { height } : undefined} title="HTML 安全沙箱正文" sandbox="" srcdoc={safeFrame}/>
    </div>
  </>;
}
