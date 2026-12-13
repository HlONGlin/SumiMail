import type { TargetedSubmitEvent } from 'preact';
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

const oauthErrors = new Map([
  ['signup_disabled', '当前站点未开放新用户注册，请使用已绑定的 GitHub 账号。'],
  ['oauth_state', 'GitHub 登录请求已过期或失效，请重新发起登录。'],
  ['oauth_failed', 'GitHub 登录未完成，请重试。'],
]);

export function Login({ config, github, canRegister, siteNotice, adminContact, theme, toggle, signedIn }: {
  config: TurnstileConfig; github: boolean; canRegister: boolean; siteNotice: string; adminContact: string; theme: string; toggle: () => void; signedIn: () => Promise<void>;
}) {
  const [registering, setRegistering] = useState(false);
  const [token, setToken] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [challengeError, setChallengeError] = useState('');
  const [request, setRequest] = useState(0);
  const challenge = useRef<HTMLDivElement>(null);
  const widget = useRef<string | undefined>(undefined);
  useEffect(() => {
    const url = new URL(location.href);
    const code = url.searchParams.get('auth_error');
    if (code === null) return;
    setError(oauthErrors.get(code) ?? 'GitHub 登录未完成，请重试。');
    url.searchParams.delete('auth_error');
    history.replaceState(history.state, '', url);
  }, []);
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

  async function submit(event: TargetedSubmitEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = new FormData(event.currentTarget);
    setBusy(true);
    setError('');
    try {
      await api(registering ? '/auth/register' : '/auth/login', 'POST', { username: form.get('username'), password: form.get('password'), turnstileToken: token });
      await signedIn();
    } catch (failure) {
      setError(errorText(failure));
      if (widget.current) { setToken(''); cloudflare.turnstile?.reset(widget.current); }
    } finally { setBusy(false); }
  }

  return <div class="login-page">
    <header class="simple-top"><Brand/><ThemeButton theme={theme} toggle={toggle}/></header>
    <main class="login-center">
      <section class="login-card" aria-labelledby="login-title">
        <Brand/>
        <h1 id="login-title">{registering ? '注册墨邮' : '登录墨邮'}</h1>
        {siteNotice && <p class="muted">{siteNotice}</p>}
        {error && <p class="error" role="alert">{error}</p>}
        {github && <>
          <a class="button github-login" href="/api/auth/github" onClick={() => {
            try { if (location.hash.startsWith('#original/')) sessionStorage.setItem('original', location.hash); } catch { /* optional */ }
          }}>
            <svg width="16" height="16" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">
              <path d="M12 2a10 10 0 0 0-3.16 19.49c.5.09.68-.22.68-.48v-1.86c-2.78.61-3.37-1.18-3.37-1.18-.46-1.16-1.11-1.47-1.11-1.47-.91-.62.07-.61.07-.61 1 .07 1.53 1.03 1.53 1.03.89 1.53 2.34 1.09 2.91.83.09-.65.35-1.09.64-1.34-2.22-.25-4.55-1.11-4.55-4.94 0-1.09.39-1.98 1.03-2.68-.1-.25-.45-1.27.1-2.65 0 0 .84-.27 2.75 1.02a9.57 9.57 0 0 1 5 0c1.91-1.29 2.75-1.02 2.75-1.02.55 1.38.2 2.4.1 2.65.64.7 1.03 1.59 1.03 2.68 0 3.84-2.34 4.68-4.57 4.93.36.31.68.92.68 1.85v2.76c0 .27.18.58.69.48A10 10 0 0 0 12 2Z"/>
            </svg>
            使用 GitHub 登录
          </a>
          <div class="login-divider">或使用账号密码</div>
        </>}
        <form class="login-form" onSubmit={submit}>
          <label>用户名<input name="username" autocomplete="username" required maxLength={20} autoFocus={!github}/></label>
          <label>密码<input name="password" type="password" autocomplete={registering ? 'new-password' : 'current-password'} minLength={8} required maxLength={4096}/></label>
          {config.enabled && <div ref={challenge} class="turnstile"/>}
          {challengeError && <div class="inline"><p class="error" role="alert">{challengeError}</p><button type="button" onClick={() => setRequest(n => n + 1)}>重试</button></div>}
          <button type="submit" class="primary" disabled={busy || (config.enabled && !token)}>{busy ? '提交中…' : registering ? '创建账号' : '登录'}</button>
        </form>
        {canRegister && <button type="button" class="quiet" onClick={() => { setRegistering(!registering); setError(''); }}>{registering ? '返回登录' : '注册新账号'}</button>}
        {adminContact && <p class="muted">联系管理员 · {adminContact}</p>}
      </section>
    </main>
  </div>;
}
