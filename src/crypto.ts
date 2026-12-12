const encoder = new TextEncoder();
const decoder = new TextDecoder();
const signingKeys = new Map<string, Promise<CryptoKey>>();

export function b64(bytes: Uint8Array): string {
  return btoa(String.fromCharCode(...bytes));
}

export function decodeBase64(value: string): string {
  return decoder.decode(Uint8Array.from(atob(value), char => char.charCodeAt(0)));
}

export function encodeBase64(value: string): string {
  return b64(encoder.encode(value));
}

export function base64url(value: string): string {
  return value.replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

export function fromBase64url(value: string): string {
  return value.replace(/-/g, '+').replace(/_/g, '/');
}

export function token(bytes: number): string {
  return base64url(b64(crypto.getRandomValues(new Uint8Array(bytes))));
}

export async function sha256(value: string): Promise<Uint8Array> {
  return new Uint8Array(await crypto.subtle.digest('SHA-256', encoder.encode(value)));
}

export async function sha256Hex(value: string): Promise<string> {
  return Array.from(await sha256(value), byte => byte.toString(16).padStart(2, '0')).join('');
}

export async function legacyPasswordHash(password: string, salt: string) {
  return b64(await sha256(password + salt));
}

export async function legacyPasswordMatches(password: string, hash: string | null, salt: string) {
  if (hash === null) return false;
  const expected = await legacyPasswordHash(password, salt);
  if (expected.length !== hash.length) return false;
  const subtle = crypto.subtle as SubtleCrypto & { timingSafeEqual(a: Uint8Array, b: Uint8Array): boolean };
  return subtle.timingSafeEqual(encoder.encode(expected), encoder.encode(hash));
}

function signingKey(secret: string) {
  let key = signingKeys.get(secret);
  if (!key) {
    if (signingKeys.size >= 4) signingKeys.clear();
    key = crypto.subtle.importKey('raw', encoder.encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign', 'verify']);
    signingKeys.set(secret, key);
  }
  return key;
}

async function hmac(secret: string, data: string) {
  return new Uint8Array(await crypto.subtle.sign('HMAC', await signingKey(secret), encoder.encode(data)));
}

export async function hmacHex(secret: string, data: string) {
  return Array.from(await hmac(secret, data), byte => byte.toString(16).padStart(2, '0')).join('');
}

export async function sign(secret: string, data: string): Promise<string> {
  return base64url(b64(await hmac(secret, data)));
}

export async function verify(secret: string, data: string, signature: string): Promise<boolean> {
  if (!/^[A-Za-z0-9_-]{43}$/.test(signature)) return false;
  const bytes = Uint8Array.from(atob(fromBase64url(signature)), char => char.charCodeAt(0));
  return crypto.subtle.verify('HMAC', await signingKey(secret), bytes, encoder.encode(data));
}
