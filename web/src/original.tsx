import { useEffect, useState } from 'preact/hooks';
import { api, mailPath, type MailDetail } from './api';
import { Reader } from './reader';
import { Brand } from './ui';

export function Original() {
  const [, box, id] = /^#original\/([\w-]+)\/([\w-]+)$/.exec(location.hash) ?? [];
  const [message, setMessage] = useState<MailDetail>();
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    if (!box || !id) return;
    const request = new AbortController();
    void api<{ message: MailDetail }>(mailPath(box, id) + '?view=reader', 'GET', undefined, request.signal)
      .then(result => setMessage(result.message)).catch(() => { if (!request.signal.aborted) setFailed(true); });
    return () => request.abort();
  }, [box, id]);
  return <main class="shared-main">
    <header class="shared-head"><Brand/><a class="button" href="/">返回收件箱</a></header>
    {message ? <Reader original message={message} downloadBase={`/api/v2/emails/${box}/messages/${id}`}/> :
      failed || !id ? <p role="alert">无法打开原件，请检查登录账号、网络或邮件是否已过期、删除。 <button onClick={() => location.reload()}>重试</button></p> :
      <p role="status">正在打开原件…</p>}
  </main>;
}
