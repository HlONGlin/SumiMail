import { api } from './api';

export async function removeBoxes(ids: string[], only: 'empty' | 'due' | undefined, removed: (ids: string[]) => void) {
  for (let offset = 0; offset < ids.length; offset += 50) {
    const result = await api<{ deletedIds: string[] }>('/v2/emails/batch-delete', 'POST', { ids: ids.slice(offset, offset + 50), only });
    removed(result.deletedIds);
  }
}

export async function extendBoxes(ids: string[], extendMs: number) {
  for (let offset = 0; offset < ids.length; offset += 50) {
    await api('/v2/emails/batch-extend', 'POST', { ids: ids.slice(offset, offset + 50), extendMs });
  }
}
