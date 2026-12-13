import type { EmailRow, Env, OtpSummary } from '../types';

const ttl = 300;
export const boxOtp = (id: string) => 'otp:box:' + id;
const revisionKey = (id: string) => 'otp:revision:' + id;

interface CachedOtp extends OtpSummary {
  owner: string;
  expiresAt: number;
  revision: string | null;
}

export function otpRevision(env: Env, id: string) {
  return env.SITE_CONFIG.get(revisionKey(id), { cacheTtl: 30 });
}

export async function cachedOtp(env: Env, id: string, owner: string, after: number): Promise<OtpSummary | null> {
  try {
    const row = await env.SITE_CONFIG.get<CachedOtp>(boxOtp(id), { type: 'json', cacheTtl: 30 });
    if (!row || row.owner !== owner || !Number.isFinite(row.expiresAt) || row.expiresAt <= Date.now() ||
        typeof row.receivedAt !== 'number' || row.receivedAt <= after || row.revision !== await otpRevision(env, id)) return null;
    return { otp: row.otp, verifyLink: row.verifyLink, from: row.from, receivedAt: row.receivedAt };
  } catch {
    return null;
  }
}

export async function publishOtp(env: Env, box: EmailRow, summary: OtpSummary, revision: string | null) {
  const key = boxOtp(box.id);
  const current = await env.SITE_CONFIG.get<CachedOtp>(key, 'json');
  if (current?.revision === revision && (current.receivedAt ?? 0) > (summary.receivedAt ?? 0)) return;
  const row = { ...summary, owner: box.userId, expiresAt: box.expires_at, revision };
  try {
    await env.SITE_CONFIG.put(key, JSON.stringify(row), { expirationTtl: ttl });
  } catch {
    // A rapid repeat can hit KV's per-key write limit. Prefer the D1 result over the older cached OTP.
    await invalidateOtp(env, box.id);
  }
}

export async function invalidateOtp(env: Env, id: string) {
  // A receive that started before this mutation may still finish its KV put. Its revision will no longer match.
  const version = crypto.randomUUID();
  const update = async () => {
    try {
      await env.SITE_CONFIG.put(revisionKey(id), version, { expirationTtl: ttl * 2 });
    } catch {
      // KV allows at most one write per key per second. Undo may follow a deletion immediately.
      await new Promise(resolve => setTimeout(resolve, 1100));
      await env.SITE_CONFIG.put(revisionKey(id), version, { expirationTtl: ttl * 2 });
    }
  };
  await Promise.all([update(), env.SITE_CONFIG.delete(boxOtp(id))]);
}
