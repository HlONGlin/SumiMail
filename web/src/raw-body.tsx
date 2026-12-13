import { useMemo, useState } from 'preact/hooks';
import { rawMailFrame } from './raw-mail-html';

export function RawBody({ html }: { html: string }) {
  const [tall, setTall] = useState(false);
  const [loadImages, setLoadImages] = useState(true);
  const [showSource, setShowSource] = useState(false);
  const frame = useMemo(() => rawMailFrame(html, loadImages), [html, loadImages]);

  return <>
    <div class="inline">
      <button type="button" aria-pressed={loadImages} onClick={() => setLoadImages(!loadImages)}>{loadImages ? '已加载外链图片' : '加载外链图片'}</button>
      <button type="button" aria-pressed={tall} onClick={() => setTall(!tall)}>{tall ? '恢复默认高度' : '加高画布'}</button>
      <button type="button" aria-pressed={showSource} onClick={() => setShowSource(!showSource)}>{showSource ? '返回原版渲染' : '查看 HTML 源码'}</button>
    </div>
    {showSource ? <pre class="letter-body json">{html}</pre> :
      <div class="frame-wrap frame-wrap-raw">
        <iframe class={'mail-frame mail-frame-raw' + (tall ? ' tall' : '')} title="完全原版邮件正文"
          sandbox="allow-popups allow-popups-to-escape-sandbox" referrerpolicy="no-referrer" srcdoc={frame}/>
      </div>}
  </>;
}
