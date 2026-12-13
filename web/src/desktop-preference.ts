export const desktopKey = 'sumimail-desktop-notifications';
export const soundKey = 'sumimail-mail-sound';

export function desktopEnabled(key = desktopKey) {
  try { return localStorage.getItem(key) === 'true'; } catch { return false; }
}
