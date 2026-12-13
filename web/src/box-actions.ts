import { api, segment, type Mailbox } from './api';
import { protectedBox } from './box-fields';

type OnBatch = (done: string[]) => void;
type Notice = (message: string) => void;
type Refresh = (force: boolean) => Promise<unknown>;

async function runBatches(ids: string[], verb: string, send: (batch: string[]) => Promise<string[]>,
  done: OnBatch, notice: Notice, refresh: Refresh) {
  let count = 0;
  try {
    for (let offset = 0; offset < ids.length; offset += 50) {
      const completed = await send(ids.slice(offset, offset + 50));
      done(completed);
      count += completed.length;
      notice(`已${verb} ${count} / ${ids.length}`);
    }
    notice(`已${verb} ${count} 个邮箱。`);
  } finally { await refresh(true); }
}

export async function removeBoxes(ids: string[], only: 'empty' | 'due' | undefined, done: OnBatch, notice: Notice, refresh: Refresh,
  address?: string, box?: Mailbox) {
  if (address) {
    const warning = box && protectedBox(box) ? '此邮箱受保护。仍要删除 ' : '删除 ';
    if (!window.confirm(warning + address + ' 及其中的邮件？')) return;
    await api('/emails/' + segment(ids[0]), 'DELETE');
    done(ids); notice('邮箱已删除。'); await refresh(true);
    return;
  }
  if (!window.confirm(`删除当前范围内的 ${ids.length} 个临时邮箱及其中的邮件？`)) return;
  return runBatches(ids, '删除', async batch => {
    const result = await api<{ deletedIds: string[] }>('/v2/emails/batch-delete', 'POST', { ids: batch, only });
    return result.deletedIds;
  }, done, notice, refresh);
}

export function extendBoxes(ids: string[], extendMs: number, done: OnBatch, notice: Notice, refresh: Refresh) {
  return runBatches(ids, '更新', async batch => {
    await api('/v2/emails/batch-extend', 'POST', { ids: batch, extendMs });
    return batch;
  }, done, notice, refresh);
}
