// A template parses email markup in an inert tree. Only fresh elements and text cross into the safe frame.
const formatting = new Set('p div span br hr h1 h2 h3 h4 h5 h6 b strong i em u s small sub sup blockquote pre code ul ol li dl dt dd table thead tbody tfoot tr td th caption'.split(' '));
const hidden = new Set('script style iframe object embed template noscript svg math head title textarea select'.split(' '));

export function safeMailHtml(html: string) {
  const source = document.createElement('template');
  source.innerHTML = html;
  const output = document.createElement('div');
  function append(node: Node, parent: HTMLElement, depth: number) {
    if (node.nodeType === Node.TEXT_NODE) {
      parent.append(document.createTextNode(node.textContent ?? ''));
      return;
    }
    if (!(node instanceof Element) || depth > 48 || hidden.has(node.localName)) return;
    const target = formatting.has(node.localName) ? document.createElement(node.localName) : parent;
    if (target !== parent) parent.append(target);
    for (const child of node.childNodes) append(child, target, depth + 1);
  }
  for (const child of source.content.childNodes) append(child, output, 0);
  return output;
}

export function mailFrame(sanitized: string, paper = false) {
  const csp = "default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'";
  return '<!doctype html><html><head><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="' + csp + '">' +
    '<style>:root{color-scheme:' + (paper ? 'light;background:#FAF8F4;color:#25211D' : 'light dark') + '}body{font:15px/1.65 system-ui;overflow-wrap:anywhere;margin:20px}td,th{padding:4px 8px}pre{white-space:pre-wrap}</style></head><body>' +
    sanitized + '</body></html>';
}
