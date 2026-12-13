import type { Env } from '../types';
import { inboxHub } from './inbox-hub';
import { invalidateOtp } from './otp-cache';
import { boxVersion, publishVersion, userVersion } from './versions';

export const DAY = 86_400_000;
export const TRASH_RETENTION = 7 * DAY;

export async function messagesChanged(env: Env, owner: string, affected: string | string[]) {
  const ids = typeof affected === 'string' ? [affected] : [...new Set(affected)];
  for (let index = 0; index < ids.length; index += 20) {
    const group = ids.slice(index, index + 20);
    const keys = group.map(boxVersion);
    if (index + 20 >= ids.length) keys.push(userVersion(owner));
    await Promise.all([publishVersion(env, keys), ...group.map(id => invalidateOtp(env, id))]);
  }
  await inboxHub(env, owner)?.messagesChanged().catch(() => console.error('Inbox hub refresh failed'));
}
