import type { ComponentChildren } from 'preact';
import { useEffect, useRef, useState } from 'preact/hooks';

export const shortDate = new Intl.DateTimeFormat('zh-CN', {
  month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hour12: false,
});
export const fullDate = new Intl.DateTimeFormat('zh-CN', { dateStyle: 'medium', timeStyle: 'short' });
export const formatTime = (value: string | number, format = shortDate) => format.format(new Date(value));

export function Brand() {
  return <a class="brand" href="/" aria-label="SumiMail 墨邮首页">
    <svg viewBox="0 0 24 24" width="26" height="26" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="square">
      <rect x="1.5" y="1.5" width="21" height="21" rx="3.5" fill="var(--accent-soft)"/>
      <path d="M6.5 8.5L12 12.8L17.5 8.5" stroke-width="1.6"/>
      <path d="M7.5 16H16.5" stroke-width="1.4" opacity=".7"/>
    </svg>
    <span>SumiMail<i>墨邮</i></span>
  </a>;
}

export function ThemeButton({ theme, toggle }: { theme: string; toggle: () => void }) {
  return <button type="button" class="theme" onClick={toggle} aria-label="切换深浅色">
    {theme === 'dark' ? '☀ 素宣' : '☾ 玄曜'}
  </button>;
}

export function Modal({ title, close, children, size = '' }: {
  title: string; close: () => void; children: ComponentChildren; size?: 'full' | 'command' | 'wide' | '';
}) {
  const ref = useRef<HTMLDialogElement>(null);
  useEffect(() => { ref.current?.showModal(); }, []);
  return <dialog ref={ref} class={'modal ' + size} aria-label={title} onCancel={event => { event.preventDefault(); close(); }}>
    <header class="modal-head"><h2>{title}</h2><button type="button" onClick={close} aria-label="关闭">×</button></header>
    {children}
  </dialog>;
}

export async function copyText(value: string) {
  if (navigator.clipboard) {
    await navigator.clipboard.writeText(value);
    return;
  }
  const input = document.createElement('textarea');
  input.className = 'clipboard';
  input.value = value;
  input.readOnly = true;
  (document.querySelector('dialog:modal') ?? document.body).append(input);
  input.select();
  try {
    if (!document.execCommand('copy')) throw new Error('Clipboard unavailable');
  } finally { input.remove(); }
}

export function Copy({ value, label, className = '', title }: {
  value: string; label: ComponentChildren; className?: string; title?: string;
}) {
  const [result, setResult] = useState('');
  const timer = useRef<number | undefined>(undefined);
  useEffect(() => () => window.clearTimeout(timer.current), []);
  useEffect(() => { setResult(''); }, [value]);
  return <button type="button" class={className} title={title} onClick={async () => {
    window.clearTimeout(timer.current);
    try { await copyText(value); setResult('✓ 已复制'); }
    catch { setResult('复制失败'); }
    timer.current = window.setTimeout(() => setResult(''), 1500);
  }}><span aria-live="polite">{result || label}</span></button>;
}
