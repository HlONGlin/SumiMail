import type { FeedMessage } from './api';

const key = 'sumimail-desktop-notifications';
export function desktopEnabled() {
  try { return localStorage.getItem(key) === 'true'; } catch { return false; }
}

export async function setDesktopEnabled(enabled: boolean) {
  if (enabled && (!('Notification' in window) || await Notification.requestPermission() !== 'granted')) {
    throw new Error('浏览器未授予桌面通知权限。');
  }
  localStorage.setItem(key, String(enabled));
}

export function notifyNewMail(messages: FeedMessage[]) {
  if (!messages.length || !desktopEnabled() || !('Notification' in window) || Notification.permission !== 'granted') return;
  const [latest] = messages;
  try {
    new Notification(messages.length > 1 ? '墨邮 · ' + messages.length + ' 封新邮件' : latest.subject || '墨邮 · 新邮件', {
      body: latest.email, icon: '/icon.svg', tag: 'sumimail-new-mail',
    });
  } catch { /* Some mobile browsers only support service worker notifications. */ }
}
