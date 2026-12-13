import { HTTPException } from 'hono/http-exception';
import type { Ctx } from './types';

export function fail(status: 400 | 401 | 403 | 404 | 409 | 410 | 413 | 502 | 503, message: string): never {
  throw new HTTPException(status, { message });
}

export async function jsonObject(request: Request): Promise<Record<string, unknown>> {
  const maximum = 64 * 1024;
  if (Number(request.headers.get('Content-Length')) > maximum) fail(413, 'JSON body is too large');
  const reader = request.body?.getReader();
  if (!reader) fail(400, 'Invalid JSON body');
  const decoder = new TextDecoder('utf-8', { fatal: true });
  let size = 0;
  let source = '';
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > maximum) {
        await reader.cancel().catch(() => {});
        fail(413, 'JSON body is too large');
      }
      source += decoder.decode(value, { stream: true });
    }
    const data: unknown = JSON.parse(source + decoder.decode());
    if (!data || typeof data !== 'object' || Array.isArray(data)) fail(400, 'Expected a JSON object');
    return data as Record<string, unknown>;
  } catch (error) {
    if (error instanceof HTTPException) throw error;
    fail(400, 'Invalid JSON body');
  } finally {
    reader.releaseLock();
  }
}

export function sameOrigin(c: Ctx) {
  const origin = c.req.header('Origin');
  if (origin && origin !== new URL(c.req.url).origin) fail(403, 'Origin not allowed');
  if (c.req.header('Sec-Fetch-Site') === 'cross-site') fail(403, 'Origin not allowed');
}

export function boundedInteger(value: string | undefined, fallback: number, min: number, max: number) {
  if (value === undefined) return fallback;
  const number = Number(value);
  if (!/^\d+$/.test(value) || !Number.isInteger(number) || number < min || number > max) {
    fail(400, 'Invalid numeric parameter');
  }
  return number;
}

export function batchIds(ids: unknown) {
  if (!Array.isArray(ids) || ids.length < 1 || ids.length > 50 ||
      ids.some(id => typeof id !== 'string' || !id || id.length > 128)) fail(400, 'Provide between 1 and 50 ids');
  return ids as string[];
}
