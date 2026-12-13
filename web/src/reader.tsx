import { useState } from 'preact/hooks';
import type { FeedMessage, MailDetail } from './api';
import { lazyPanel } from './lazy';
import { Copy, copyText, formatTime, fullDate } from './ui';

const HtmlBody = lazyPanel(() => import('./html-body').then(module => module.HtmlBody));
const RawBody = lazyPanel(() => import('./raw-body').then(module => module.RawBody));
type View = 'plain' | 'raw' | 'html' | 'json';
const VIEW_KEY = 'sumimail-reader-view';
const modes: { id: View; label: string }[] = [
  { id: 'plain', label: '纯净提炼' },
  { id: 'raw', label: '完全原版' },
  { id: 'html', label: '安全沙箱' },
  { id: 'json', label: 'v2 JSON' },
];

function savedView(): View {
  try {
    const value = localStorage.getItem(VIEW_KEY);
    if (value === 'plain' || value === 'raw' || value === 'html' || value === 'json') return value;
  } catch { /* ignore storage errors */ }
  return 'plain';
}

export function OtpPlaque({ otp, verifyLinks }: { otp: string | null; verifyLinks: string[] }) {
  const links = verifyLinks.filter(link => link.startsWith('https://'));
  if (!otp && !links.length) return null;
  return <div class="otp-plaque">
    <div><small>{otp ? '一次性验证码' : '邮件验证'}</small>
      {otp && <div class="otp-value">{/^\d{6}$/.test(otp) ? <>{otp.slice(0, 3)}<b> · </b>{otp.slice(3)}</> : otp}</div>}</div>
    <div class="reader-actions">
      {otp && <Copy value={otp} label="复制验证码" className="primary"/>}
      {links.map((link, index) => <a class="button" key={link} href={link} target="_blank" rel="noopener noreferrer">打开验证链接{links.length > 1 ? ' ' + (index + 1) : ''} ↗</a>)}
    </div>
  </div>;
}

export function Reader({ message, summary, downloadBase }: { message: MailDetail; summary?: FeedMessage; downloadBase?: string }) {
  const [mode, setMode] = useState<View>(savedView);
  const otp = summary?.otp ?? message.otp;
  const verifyLink = summary?.verifyLink ?? message.verifyLink;
  const links = [...new Set([...(verifyLink ? [verifyLink] : []), ...(message.verifyLinks ?? [])])].slice(0, 3);
  const text = message.content.trim();
  const [copied, setCopied] = useState('');
  async function plainText() {
    if (text || !message.html) return text;
    const { safeMailHtml } = await import('./mail-html');
    return safeMailHtml(message.html).textContent ?? '';
  }
  async function print() {
    const content = await plainText();
    const body = document.createElement('article');
    body.className = 'print-letter';
    const title = document.createElement('h1');
    title.textContent = message.subject || '无主题';
    const paragraphs = document.createElement('p');
    paragraphs.textContent = content;
    body.append(title, paragraphs);
    document.body.append(body);
    try { window.print(); } finally { body.remove(); }
  }
  function pickMode(next: View) {
    setMode(next);
    try { localStorage.setItem(VIEW_KEY, next); } catch { /* ignore */ }
  }
  return <article class="letter">
    <header class="letter-head">
      <time dateTime={new Date(message.received_at).toISOString()}>{formatTime(message.received_at, fullDate)}</time>
      <h1>{message.subject || '无主题'}</h1>
      <dl><dt>发件人</dt><dd>{message.from_address || '未知'}</dd><dt>收件箱</dt><dd>{summary?.email || message.to_address || '—'}</dd></dl>
    </header>
    <OtpPlaque otp={otp} verifyLinks={links}/>
    {downloadBase && <div class="inline reader-actions">
      <button type="button" onClick={() => { void plainText().then(copyText).then(() => setCopied('✓ 已复制全文'), () => setCopied('复制失败')); }}>{copied || '复制全文'}</button>
      <button type="button" onClick={() => void print()}>打印</button>
      <a class="button" href={downloadBase + '/original'} download>下载 .eml</a>
    </div>}
    <div class="segments" role="group" aria-label="邮件视图">
      {modes.map(item => <button key={item.id} type="button" aria-pressed={mode === item.id} onClick={() => pickMode(item.id)}>{item.label}</button>)}
    </div>
    {!!message.attachments?.length && <ul class="attachment-list" aria-label="附件">{message.attachments.map((file, index) => <li key={index}>⌑ {
      downloadBase && file.downloadable ? <a href={downloadBase + '/attachments/' + index} download>{file.filename || '未命名附件'}</a> : file.filename || '未命名附件'
    } · {file.mimeType} · {file.size} B</li>)}</ul>}
    {mode === 'plain' && (text || !message.html) && <div class="letter-body">{text || '此邮件没有正文。'}</div>}
    {(mode === 'html' || mode === 'raw') && !message.html && <p class="letter-body">{text || '此邮件没有 HTML 正文。'}</p>}
    {message.html && (mode === 'html' || (mode === 'plain' && !text)) && <HtmlBody html={message.html} mode={mode}/>}
    {message.html && mode === 'raw' && <RawBody html={message.html}/>}
    {mode === 'json' && <pre class="letter-body json">{JSON.stringify({ ...summary, otp, verifyLink, message }, null, 2)}</pre>}
  </article>;
}
