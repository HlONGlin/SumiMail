import { useLayoutEffect, useMemo, useRef, useState } from 'preact/hooks';
import { mailFrame, rawMailFrame, safeMailHtml } from './mail-html';

export function HtmlBody({ html, mode }: { html: string; mode: 'plain' | 'html' | 'raw' }) {
  const [paper, setPaper] = useState(false);
  const [expanded, setExpanded] = useState(false);
  const [tall, setTall] = useState(false);
  const [loadImages, setLoadImages] = useState(true);
  const [showSource, setShowSource] = useState(false);
  const [height, setHeight] = useState(320);
  const measure = useRef<HTMLDivElement>(null);
  const safe = useMemo(() => mode === 'raw' ? null : safeMailHtml(html), [html, mode]);
  const safeFrame = useMemo(() => mode === 'html' && safe ? mailFrame(safe.innerHTML, paper) : '', [mode, safe, paper]);
  const rawFrame = useMemo(() => mode === 'raw' ? rawMailFrame(html, loadImages) : '', [mode, html, loadImages]);

  useLayoutEffect(() => {
    const element = measure.current;
    if (!expanded || mode !== 'html' || !element || !safe) return;
    element.replaceChildren(...Array.from(safe.childNodes, node => node.cloneNode(true)));
    const update = () => setHeight(element.offsetHeight + 3);
    const observer = new ResizeObserver(update);
    observer.observe(element); update();
    return () => observer.disconnect();
  }, [expanded, mode, safe]);

  if (mode === 'plain') return <div class="letter-body">{safe?.textContent || '此邮件没有正文。'}</div>;

  if (mode === 'raw') {
    return <>
      <div class="inline">
        <button type="button" aria-pressed={loadImages} onClick={() => setLoadImages(!loadImages)}>{loadImages ? '已加载外链图片' : '加载外链图片'}</button>
        <button type="button" aria-pressed={tall} onClick={() => setTall(!tall)}>{tall ? '恢复默认高度' : '加高画布'}</button>
        <button type="button" aria-pressed={showSource} onClick={() => setShowSource(!showSource)}>{showSource ? '返回原版渲染' : '查看 HTML 源码'}</button>
      </div>
      {showSource ? <pre class="letter-body json">{html}</pre> :
        <div class="frame-wrap frame-wrap-raw">
          <iframe class={'mail-frame mail-frame-raw' + (tall ? ' tall' : '')} title="完全原版邮件正文"
            sandbox="allow-popups allow-popups-to-escape-sandbox" referrerpolicy="no-referrer" srcdoc={rawFrame}/>
        </div>}
    </>;
  }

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
