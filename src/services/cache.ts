export const CACHE_SECONDS = 30;
const edgeCache = () => caches.open('sumimail-v1');
export const CACHE_PATH = '/__sumimail_cache__/';

function internalKey(origin: string, key: string): Request {
  return new Request(origin + CACHE_PATH + key);
}

export async function cacheGet<T>(origin: string, key: string): Promise<T | null> {
  try {
    const entry = await (await edgeCache()).match(internalKey(origin, key));
    if (entry && Number(entry.headers.get('X-Valid-Until')) > Date.now()) return await entry.json<T>();
  } catch {
    // A cache outage falls back to the authoritative binding.
  }
  return null;
}

export async function cachePut(origin: string, key: string, data: unknown, validUntil: number) {
  try {
    if (validUntil > Date.now()) {
      await (await edgeCache()).put(internalKey(origin, key), Response.json(data, {
        headers: { 'Cache-Control': 'max-age=' + CACHE_SECONDS, 'X-Valid-Until': String(validUntil) },
      }));
    }
  } catch {
    // The cache only accelerates reads.
  }
}

export async function cacheDelete(origin: string, key: string) {
  try {
    await (await edgeCache()).delete(internalKey(origin, key));
  } catch {
    // Absolute expiration also bounds entries when eviction is unavailable.
  }
}
