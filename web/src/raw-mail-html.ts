export function rawMailFrame(html: string, loadImages = true) {
  // Keep original email layout, CSS, links and optional remote images while blocking scripts and origin access.
  const img = loadImages ? 'https: http: data:' : 'data:';
  const style = loadImages ? "'unsafe-inline' https: http: data:" : "'unsafe-inline' data:";
  const font = loadImages ? 'https: http: data:' : 'data:';
  const csp = `default-src 'none'; script-src 'none'; style-src ${style}; img-src ${img}; font-src ${font}; form-action 'none'`;
  const inject = `<meta charset="utf-8"><meta name="referrer" content="no-referrer"><meta http-equiv="Content-Security-Policy" content="${csp}"><base target="_blank">`;
  const cleaned = html
    .replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, '')
    .replace(/<base\b[^>]*>/gi, '')
    .replace(/<meta\b[^>]*http-equiv\s*=\s*["']?(?:content-security-policy|refresh)["']?[^>]*>/gi, '');
  if (/<head\b[^>]*>/i.test(cleaned)) {
    return cleaned.replace(/<head\b[^>]*>/i, match => match + inject);
  }
  if (/<html\b[^>]*>/i.test(cleaned)) {
    return cleaned.replace(/<html\b[^>]*>/i, match => match + '<head>' + inject + '</head>');
  }
  return `<!doctype html><html><head>${inject}<style>body{margin:16px;background:#fff;color:#171614;font:15px/1.6 system-ui;overflow-wrap:anywhere}img{max-width:100%;height:auto}</style></head><body>${cleaned}</body></html>`;
}
