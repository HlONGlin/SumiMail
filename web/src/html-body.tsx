import { useMemo, useState } from 'preact/hooks';
import { mailFrame, safeMailHtml } from './mail-html';
import { lazyPanel } from './lazy';
export { safeMailHtml };

const Measure = lazyPanel(() => import('./measure').then(module => module.Measure));

export function HtmlBody({ html, mode }: { html: string; mode: 'plain' | 'html' }) {
  const [paper, setPaper] = useState(false);
  const [expanded, setExpanded] = useState(false);
  const [height, setHeight] = useState(320);
  const safe = useMemo(() => safeMailHtml(html), [html]);
  const safeFrame = useMemo(() => mode === 'html' ? mailFrame(safe.innerHTML, paper) : '', [mode, safe, paper]);

  if (mode === 'plain') return <div class="letter-body">{safe.textContent || '此邮件没有正文。'}</div>;

  return <>
    <div class="inline">
      <button type="button" aria-pressed={expanded} onClick={() => setExpanded(!expanded)}>{expanded ? '收起高度' : '展开完整高度'}</button>
      <button type="button" aria-pressed={paper} onClick={() => setPaper(!paper)}>切换纸色底</button>
    </div>
    <div class="frame-wrap">
      {expanded && <Measure safe={safe} setHeight={setHeight}/>}
      <iframe class="mail-frame" style={expanded ? { height } : undefined} title="HTML 安全沙箱正文" sandbox="" srcdoc={safeFrame}/>
    </div>
  </>;
}
