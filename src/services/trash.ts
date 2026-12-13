import type { Env } from '../types';
import { inboxHub } from './inbox-hub';
import { invalidateOtp } from './otp-cache';
import { boxVersion, publishVersion, userVersion } from './versions';

export const DAY = 86_400_000;
export const TRASH_RETENTION = 7 * DAY;

export async function messagesChanged(env: Env, owner: string, id: string) {
  await Promise.all([invalidateOtp(env, id), publishVersion(env, [boxVersion(id), userVersion(owner)])]);
  await inboxHub(env, owner)?.messagesChanged().catch(() => console.error('Inbox hub refresh failed'));
}
