import { useLayoutEffect, useMemo, useRef, useState } from 'preact/hooks';
import { extractOtp } from '../../src/services/otp';
import type { FeedMessage, MailDetail } from './api';
import { mailFrame, safeMailHtml } from './mail-html';
import { Copy, formatTime, fullDate } from './ui';

type View = 'plain' | 'html' | 'json';
const modes: { id: View; label: string }[] = [
  { id: 'plain', label: '纯净提炼' }, { id: 'html', label: 'HTML 安全沙箱' }, { id: 'json', label: 'v2 JSON' },
];

export function OtpPlaque({ otp, verifyLink }: { otp: string | null; verifyLink: string | null }) {
  const link = verifyLink?.startsWith('https://') ? verifyLink : null;
  if (!otp && !link) return null;
  return <div class="otp-plaque">
    <div><small>{otp ? '一次性验证码' : '邮件验证'}</small>
      {otp && <div class="otp-value">{/^\d{6}$/.test(otp) ? <>{otp.slice(0, 3)}<b> · </b>{otp.slice(3)}</> : otp}</div>}</div>
    <div class="reader-actions">
      {otp && <Copy value={otp} label="复制验证码" className="primary"/>}
      {link && <a class="button" href={link} target="_blank" rel="noopener noreferrer">打开验证链接 ↗</a>}
    </div>
  </div>;
}

export function Reader({ message, summary }: { message: MailDetail; summary?: FeedMessage }) {
  const [paper, setPaper] = useState(false);
  const [expanded, setExpanded] = useState(false);
  const [height, setHeight] = useState(320);
  const measure = useRef<HTMLDivElement>(null);
  const [mode, setMode] = useState<View>('plain');
  const extracted = useMemo(() => extractOtp({
    from: message.from_address, subject: message.subject, text: message.content, html: message.html ?? undefined,
  }), [message]);
  const otp = summary?.otp ?? extracted.otp;
  const verifyLink = summary?.verifyLink ?? extracted.verifyLink;
  const safe = useMemo(() => message.html ? safeMailHtml(message.html) : null, [message]);
  const frame = useMemo(() => mode === 'html' && safe ? mailFrame(safe.innerHTML, paper) : '', [mode, safe, paper]);
  const plain = message.content.trim() || safe?.textContent || '此邮件没有正文。';
  useLayoutEffect(() => {
    const element = measure.current;
    if (!expanded || !frame || !element || !safe) return;
    element.replaceChildren(...Array.from(safe.childNodes, node => node.cloneNode(true)));
    const update = () => setHeight(element.offsetHeight + 3);
    const observer = new ResizeObserver(update);
    observer.observe(element); update();
    return () => observer.disconnect();
  }, [expanded, frame, safe]);
  return <article class="letter">
    <header class="letter-head">
      <time dateTime={new Date(message.received_at).toISOString()}>{formatTime(message.received_at, fullDate)}</time>
      <h1>{message.subject || '无主题'}</h1>
      <dl><dt>发件人</dt><dd>{message.from_address || '未知'}</dd><dt>收件箱</dt><dd>{summary?.email || message.to_address || '—'}</dd></dl>
    </header>
    <OtpPlaque otp={otp} verifyLink={verifyLink}/>
    <div class="segments" role="group" aria-label="邮件视图">
      {modes.map(item => <button key={item.id} type="button" aria-pressed={mode === item.id} onClick={() => setMode(item.id)}>{item.label}</button>)}
    </div>
    {!!message.attachments?.length && <ul class="attachment-list" aria-label="附件">{message.attachments.map((file, index) => <li key={index}>⌑ {file.filename || '未命名附件'} · {file.mimeType} · {file.size} B</li>)}</ul>}
    {mode === 'html' && frame && <div class="inline"><button type="button" aria-pressed={expanded} onClick={() => setExpanded(!expanded)}>{expanded ? '收起高度' : '展开完整高度'}</button><button type="button" aria-pressed={paper} onClick={() => setPaper(!paper)}>切换纸色底</button></div>}
    {mode === 'plain' && <div class="letter-body">{plain}</div>}
    {mode === 'html' && (frame ? <div class="frame-wrap">{expanded && safe && <div ref={measure} class="frame-measure" aria-hidden="true"/>}
      <iframe class="mail-frame" style={expanded ? { height } : undefined} title="HTML 邮件正文" sandbox="" srcdoc={frame}/></div> : <p class="letter-body">此邮件没有 HTML 正文。</p>)}
    {mode === 'json' && <pre class="letter-body json">{JSON.stringify({ ...summary, otp, verifyLink, message }, null, 2)}</pre>}
  </article>;
}
