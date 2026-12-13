export function printLetter(subject: string, content: string) {
  const body = document.createElement('article');
  body.className = 'print-letter';
  const title = document.createElement('h1');
  title.textContent = subject || '无主题';
  const paragraphs = document.createElement('p');
  paragraphs.textContent = content;
  body.append(title, paragraphs);
  document.body.append(body);
  try { window.print(); } finally { body.remove(); }
}
