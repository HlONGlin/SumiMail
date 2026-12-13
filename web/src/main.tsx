import { render } from 'preact';
import { useCallback, useEffect, useState } from 'preact/hooks';
import { api, errorText, type Session } from './api';
import { lazyPanel } from './lazy';
import { Brand, ThemeButton } from './ui';
import './styles.css';

const Original = lazyPanel(() => import('./original').then(module => module.Original));
const Login = lazyPanel(() => import('./login').then(module => module.Login));
const Shared = lazyPanel(() => import('./shared').then(module => module.Shared));
const Workspace = lazyPanel(() => import('./workspace').then(module => module.Workspace));

// Only restore a same-tab GitHub sign-in target, never an arbitrary redirect URL.
try {
  const pending = sessionStorage.getItem('original');
  sessionStorage.removeItem('original');
  if (pending && !location.hash && location.pathname === '/' && /^#original\/[\w-]+\/[\w-]+$/.test(pending)) history.replaceState(null, '', pending);
} catch { /* Storage may be disabled. */ }

// A second Telegram link can reuse the same browser tab.
window.addEventListener('hashchange', event => {
  if (event.oldURL.includes('#original/') || event.newURL.includes('#original/')) location.reload();
});

function App() {
  const [theme, setTheme] = useState(document.documentElement.dataset.theme === 'light' ? 'light' : 'dark');
  const [session, setSession] = useState<Session>();
  const [error, setError] = useState('');
  const share = /^\/shared\/(message\/)?([A-Za-z0-9_-]+)\/?$/.exec(location.pathname);
  const reload = useCallback(async () => {
    setError('');
    setSession(await api<Session>('/auth/session'));
  }, []);
  const start = useCallback(() => { void reload().catch(failure => setError(errorText(failure))); }, [reload]);
  const expired = useCallback(() => { setSession(undefined); start(); }, [start]);
  useEffect(() => { if (!share) start(); }, [start]);
  function toggleTheme() {
    const next = theme === 'dark' ? 'light' : 'dark';
    document.documentElement.dataset.theme = next;
    setTheme(next);
    try { localStorage.setItem('sumimail-theme', next); } catch { /* This tab retains the active theme. */ }
  }
  if (share) return <Shared token={share[2]} messageLink={!!share[1]} theme={theme} toggleTheme={toggleTheme}/>;
  if (session?.authenticated && location.hash.startsWith('#original/')) return <Original/>;
  if (session?.authenticated) return <Workspace key={session.user.id} account={session} theme={theme} toggleTheme={toggleTheme} expired={expired} reloadSession={reload}/>;
  if (session) return <Login config={session.turnstile} github={session.oauth.github} canRegister={session.allowPasswordSignup} siteNotice={session.siteNotice} adminContact={session.adminContact} theme={theme} toggle={toggleTheme} signedIn={reload}/>;
  return <><header class="simple-top"><Brand/><ThemeButton theme={theme} toggle={toggleTheme}/></header>
    <main class="empty"><span role="status">{error || '正在连接墨邮…'}</span> {error && <button type="button" onClick={start}>重试</button>}</main></>;
}

render(<App/>, document.getElementById('app')!);
