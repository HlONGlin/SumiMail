interface MailText {
  from?: string | null;
  subject?: string;
  text?: string;
  html?: string;
}

const SIZE = 48_000;
const PROVIDERS: Record<string, RegExp> = {
  google: /(?:^|\.)(?:google\.com|accounts\.google\.com)$/i,
  github: /(?:^|\.)github\.com$/i,
  openai: /(?:^|\.)(?:openai\.com|chatgpt\.com)$/i,
  anthropic: /(?:^|\.)(?:anthropic\.com|claude\.ai)$/i,
  jetbrains: /(?:^|\.)jetbrains\.com$/i,
  discord: /(?:^|\.)(?:discord\.com|discordapp\.com)$/i,
};
const PROVIDER_CODE: Record<string, RegExp> = {
  google: /\bgoogle(?:\s+(?:account|verification|security))?\s+code\b/gi,
  github: /\bgithub(?:\s+(?:device|launch|verification))?\s+code\b/gi,
  openai: /\b(?:chatgpt|openai)(?:\s+(?:verification|security|login))?\s+code\b/gi,
  anthropic: /\b(?:claude|anthropic)(?:\s+(?:verification|login))?\s+code\b/gi,
  jetbrains: /\bjetbrains(?:\s+(?:account|verification))?\s+code\b/gi,
  discord: /\bdiscord(?:\s+(?:verification|security))?\s+code\b/gi,
};
const CODE_CONTEXT = /(?:\b(?:verification|security|confirmation|authentication|activation|login|log[ -]?in|sign[ -]?in|one[ -]time|temporary|access|password[ -]?reset|device|2fa|two[ -]factor)\s+(?:verification\s+)?(?:code|passcode|pin)\b|\b(?:otp|passcode)\b|验证码|驗證碼|校验码|校驗碼|認證碼|认证码|动态码|動態碼|确认码|確認碼|一次性(?:密码|密碼|口令)|(?:登录|登入|登錄)码)/gi;
const CODE = '(?:(?:[A-Z]{1,8})-(?:[A-Z0-9]{4,8})|[0-9]{4,8})';
const CONNECTOR = String.raw`(?:\s|[:：=]|[–—-]|\b(?:is|was|for\s+(?:this|your)\s+request)\b|(?:是|为|為))`;
const AFTER_CONTEXT = new RegExp('^' + CONNECTOR + '{0,20}(' + CODE + ')(?![\\p{L}0-9_-])', 'iu');
const BEFORE_CONTEXT = new RegExp('(?<![\\p{L}0-9_#-])(' + CODE + ')' + CONNECTOR + '{0,16}(?:is\\s+(?:your\\s+)?(?:[a-z][a-z-]{0,24}\\s+)?|(?:为|為|是)\\s*(?:您的?)?)?$', 'iu');
const STANDALONE = new RegExp('^[ \\t]*(' + CODE + ')[ \\t]*[.!。]?[ \\t]*$', 'i');
const LINK_INTENT = /\b(?:verif(?:y|ication)|confirm(?:ation)?|activate|activation|magic[ -]?link|sign[ -]?in|log[ -]?in|reset(?:\s+your)?\s+password)\b|验证|驗證|确认|確認|激活|啟用|登录|登入/i;
const LINK_PATH = /(?:^|[/?_\-])(?:verify|verification|confirm|confirmation|activate|activation|magic[-_]?link|sign[-_]?in|log[-_]?in|reset[-_]?(?:password)?|validate)(?:[/?=_\-]|$)/i;

function entities(value: string): string {
  return value.replace(/&(?:#(x[\da-f]+|\d+)|(amp|quot|apos|nbsp|lt|gt));/gi, (match, numeric: string | undefined, name: string | undefined) => {
    if (numeric) {
      const point = /^x/i.test(numeric) ? parseInt(numeric.slice(1), 16) : Number(numeric);
      return point > 0 && point <= 0x10ffff ? String.fromCodePoint(point) : '';
    }
    const chars: Record<string, string> = { amp: '&', quot: '"', apos: "'", nbsp: ' ', lt: '<', gt: '>' };
    return chars[name?.toLowerCase() ?? ''] ?? match;
  });
}

function htmlText(value: string) {
  return entities(value.replace(/<!--[\s\S]*?(?:-->|$)|<(style|script|head)\b[^>]*>[\s\S]*?(?:<\/\1\s*>|$)/gi, ' ')
    .replace(/<\/?(?:p|div|h[1-6]|tr|li|br|table)\b[^>]*>/gi, '\n').replace(/<[^>]+>/g, ''));
}

function codeCandidate(value: string, before = '', after = '') {
  if (!/\d/.test(value) || /[#€£¥$.,][ \t]*$/.test(before) ||
      /^(?:[.,]\d|\s*[%€£¥$]|\s*(?:USD|EUR|JPY|CNY|RMB|pixels?|px)\b|\s*(?:元|年))/.test(after)) return null;
  return value.toUpperCase();
}

function findCode(source: string, contexts: RegExp[], allowStandalone = false): string | null {
  const text = source.replace(/[０-９]/g, digit => String(digit.charCodeAt(0) - 0xff10)).replace(/\u00a0/g, ' ');
  for (const context of contexts.flatMap(pattern => [...text.matchAll(pattern)])) {
    const offset = context.index!;
    const rest = text.slice(offset + context[0].length, offset + context[0].length + 100);
    const next = AFTER_CONTEXT.exec(rest);
    if (next) {
      const code = codeCandidate(next[1], '', rest.slice(next[0].length));
      if (code) return code;
    }
    const prefix = text.slice(Math.max(0, offset - 100), offset);
    const prior = BEFORE_CONTEXT.exec(prefix);
    if (prior) {
      const code = codeCandidate(prior[1], prefix.slice(0, prior.index), prior[0].slice(prior[1].length));
      if (code) return code;
    }
  }
  if (allowStandalone) {
    for (const line of text.split(/\r?\n/)) {
      const value = STANDALONE.exec(line)?.[1];
      if (value && !/^(?:19|20)\d{2}$/.test(value)) {
        const code = codeCandidate(value);
        if (code) return code;
      }
    }
  }
  return null;
}

function highConfidenceLink(raw: string, label: string, subject: string, provider: RegExp | undefined) {
  try {
    const url = new URL(entities(raw).replace(/[),.;!?。]+$/, ''));
    if (url.protocol !== 'https:' || !url.hostname.includes('.') || url.username || url.password || url.port ||
        /(?:unsubscribe|opt[-_]?out|privacy|tracking|pixel)/i.test(url.pathname)) return null;
    const trustedDomain = provider?.test(url.hostname) ?? false;
    const linkPath = LINK_PATH.test(url.pathname);
    const hasToken = [...url.searchParams].some(([key, value]) => /^(?:token|code|key|hash|ticket|v|oobCode|verification[_-]?token|confirmation[_-]?token|challenge)$/i.test(key) && value.length >= 4);
    const intent = LINK_INTENT.test(label);
    const subjectIntent = LINK_INTENT.test(subject);
    if ((linkPath && (intent || hasToken || (trustedDomain && subjectIntent))) || (intent && (hasToken || trustedDomain))) return url.href;
  } catch {
    // A malformed link is not a candidate.
  }
  return null;
}

export function extractOtp(mail: MailText): { otp: string | null; verifyLink: string | null; verifyLinks: string[] } {
  const sender = (mail.from ?? '').match(/@([a-z0-9.-]+)>?\s*$/i)?.[1];
  const providerName = sender ? Object.keys(PROVIDERS).find(name => PROVIDERS[name].test(sender)) : undefined;
  const provider = providerName ? PROVIDERS[providerName] : undefined;
  const contexts = providerName ? [CODE_CONTEXT, PROVIDER_CODE[providerName]] : [CODE_CONTEXT];
  const subject = (mail.subject ?? '').slice(0, 1000);
  const text = (mail.text ?? '').slice(0, SIZE);
  const html = (mail.html ?? '').slice(0, SIZE);
  const visible = htmlText(html);
  const intent = contexts.some(pattern => subject.search(pattern) >= 0) || !!provider && LINK_INTENT.test(subject);
  const otp = findCode(subject, contexts) ?? findCode(text, contexts, intent) ?? findCode(visible, contexts, intent);
  const cleanHtml = html.replace(/<!--[\s\S]*?(?:-->|$)|<(style|script|head)\b[^>]*>[\s\S]*?(?:<\/\1\s*>|$)/gi, ' ');
  const links = new Set<string>();
  for (const match of cleanHtml.matchAll(/<a\b[^>]{0,4096}?\shref\s*=\s*(?:"([^"]{1,2048})"|'([^']{1,2048})'|([^\s>]{1,2048}))[^>]{0,4096}>([\s\S]{0,1024}?)<\/a\s*>/gi)) {
    const link = highConfidenceLink(match[1] ?? match[2] ?? match[3], htmlText(match[4]), subject, provider);
    if (link) links.add(link);
    if (links.size >= 3) break;
  }
  for (const match of text.matchAll(/https:\/\/[^\s<>'"]+/gi)) {
    if (links.size >= 3) break;
    const offset = match.index!;
    const label = text.slice(Math.max(0, offset - 96), offset).split(/\n\s*\n/).at(-1) ?? '';
    const link = highConfidenceLink(match[0], label, subject, provider);
    if (link) links.add(link);
  }
  const verifyLinks = [...links];
  return { otp, verifyLink: verifyLinks[0] ?? null, verifyLinks };
}
