export const desktopKey = 'sumimail-desktop-notifications';

export function desktopEnabled() {
  try { return localStorage.getItem(desktopKey) === 'true'; } catch { return false; }
}
