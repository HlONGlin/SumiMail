import { useEffect, useRef, useState } from 'preact/hooks';
import { api, errorText, type TurnstileConfig } from './api';
import { Brand, ThemeButton } from './ui';

interface Turnstile {
  render(element: HTMLElement, options: Record<string, unknown>): string;
  remove(id: string): void;
  reset(id: string): void;
}
const cloudflare = window as Window & { turnstile?: Turnstile };
let scriptLoad: Promise<Turnstile> | undefined;
function loadTurnstile() {
  if (cloudflare.turnstile) return Promise.resolve(cloudflare.turnstile);
  scriptLoad ??= new Promise<Turnstile>((resolve, reject) => {
    const script = document.createElement('script');
    script.src = 'https://challenges.cloudflare.com/turnstile/v0/api.js?render=explicit';
    script.async = true;
    script.onload = () => cloudflare.turnstile ? resolve(cloudflare.turnstile) : reject(new Error('安全验证加载失败'));
    script.onerror = () => { script.remove(); reject(new Error('安全验证加载失败')); };
    document.head.append(script);
  }).catch(error => { scriptLoad = undefined; throw error; });
  return scriptLoad;
}

export function Login({ config, theme, toggle, signedIn }: {
  config: TurnstileConfig; theme: string; toggle: () => void; signedIn: () => Promise<void>;
}) {
  const [token, setToken] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [challengeError, setChallengeError] = useState('');
  const [request, setRequest] = useState(0);
  const challenge = useRef<HTMLDivElement>(null);
  const widget = useRef<string | undefined>(undefined);
  useEffect(() => {
    if (!config.enabled) return;
    let disposed = false;
    setToken('');
    setChallengeError('');
    void loadTurnstile().then(engine => {
      if (disposed || !challenge.current) return;
      widget.current = engine.render(challenge.current, {
        sitekey: config.siteKey, theme, size: 'flexible', callback: setToken,
        'expired-callback': () => setToken(''),
        'error-callback': () => { setToken(''); setChallengeError('安全验证失败，请重试。'); },
      });
    }).catch(error => { if (!disposed) setChallengeError(errorText(error)); });
    return () => {
      disposed = true;
      if (widget.current) cloudflare.turnstile?.remove(widget.current);
      widget.current = undefined;
    };
  }, [config.enabled, config.siteKey, theme, request]);

  return <div class="login-page">
    <header class="simple-top"><Brand/><ThemeButton theme={theme} toggle={toggle}/></header>
    <main class="login-center">
      <form class="login-card" onSubmit={async event => {
        event.preventDefault();
        const form = new FormData(event.currentTarget);
        setBusy(true);
        setError('');
        try {
          await api('/auth/login', 'POST', { username: form.get('username'), password: form.get('password'), turnstileToken: token });
          await signedIn();
        } catch (failure) {
          setError(errorText(failure));
          if (widget.current) { setToken(''); cloudflare.turnstile?.reset(widget.current); }
        } finally { setBusy(false); }
      }}>
        <Brand/>
        <h1>登录墨邮</h1>
        <label>用户名<input name="username" autocomplete="username" required maxLength={20} autoFocus/></label>
        <label>密码<input name="password" type="password" autocomplete="current-password" required maxLength={4096}/></label>
        {config.enabled && <div ref={challenge} class="turnstile"/>}
        {challengeError && <div class="inline"><p class="error" role="alert">{challengeError}</p><button type="button" onClick={() => setRequest(n => n + 1)}>重试</button></div>}
        {error && <p class="error" role="alert">{error}</p>}
        <button type="submit" class="primary" disabled={busy || (config.enabled && !token)}>{busy ? '登录中…' : '登录'}</button>
      </form>
    </main>
  </div>;
}
