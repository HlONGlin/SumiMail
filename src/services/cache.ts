export const CACHE_SECONDS = 30;
export const L1_MS = 5_000;
const L1_LIMIT = 512;
const local = new Map<string, { data: unknown; until: number }>();
const edgeCache = () => caches.open('sumimail-v1');
export const CACHE_PATH = '/__sumimail_cache__/';

function internalKey(origin: string, key: string): string {
  return origin + CACHE_PATH + key;
}

function remember(key: string, data: unknown, validUntil: number) {
  const now = Date.now();
  if (validUntil <= now) return;
  local.delete(key);
  if (local.size >= L1_LIMIT) local.delete(local.keys().next().value!);
  local.set(key, { data, until: Math.min(validUntil, now + L1_MS) });
}

export async function cacheGet<T>(origin: string, key: string): Promise<T | null> {
  const path = internalKey(origin, key);
  const cached = local.get(path);
  if (cached && cached.until > Date.now()) return cached.data as T;
  local.delete(path);
  try {
    const entry = await (await edgeCache()).match(path);
    const validUntil = Number(entry?.headers.get('X-Valid-Until'));
    if (entry && validUntil > Date.now()) {
      const data = await entry.json<T>();
      if (validUntil <= Date.now()) return null;
      remember(path, data, validUntil);
      return data;
    }
  } catch {
    // A cache outage falls back to the authoritative binding.
  }
  return null;
}

export async function cachePut(origin: string, key: string, data: unknown, validUntil: number) {
  if (validUntil <= Date.now()) return;
  const path = internalKey(origin, key);
  remember(path, data, validUntil);
  try {
    await (await edgeCache()).put(path, Response.json(data, {
      headers: { 'Cache-Control': 'max-age=' + CACHE_SECONDS, 'X-Valid-Until': String(validUntil) },
    }));
  } catch {
    // L1 still accelerates reads within this isolate.
  }
}

export async function cacheDelete(origin: string, key: string) {
  const path = internalKey(origin, key);
  local.delete(path);
  try {
    await (await edgeCache()).delete(path);
  } catch {
    // Absolute expiration also bounds entries when eviction is unavailable.
  } finally {
    local.delete(path);
  }
}
