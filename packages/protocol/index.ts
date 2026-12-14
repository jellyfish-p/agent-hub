// Agent Hub a2. Both Node and the browser use Web Crypto. The authenticated
// label binds the payload to a route/request (or a library object and chunk).
export const API = 'a2';
export const CHUNK = 384 * 1024;
export const MAX_FILE = 64 * 1024 * 1024;
const encoder = new TextEncoder();
const decoder = new TextDecoder('utf-8', { fatal: true });

export function b64(bytes: Uint8Array): string {
  let str = '';
  for (let i = 0; i < bytes.length; i += 8192)
    str += String.fromCharCode(...bytes.subarray(i, i + 8192));
  return btoa(str);
}

export function unb64(s: string) {
  return Uint8Array.from(atob(s), (c) => c.charCodeAt(0));
}

function hex(bytes: Uint8Array) {
  return Array.from(bytes, (x) => x.toString(16).padStart(2, '0')).join('');
}

export function id() {
  return hex(crypto.getRandomValues(new Uint8Array(16)));
}

// SubtleCrypto requires an ArrayBuffer, even when passed a typed array view.
function input(bytes: Uint8Array): Uint8Array<ArrayBuffer> {
  return bytes.buffer instanceof ArrayBuffer
    ? new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength)
    : new Uint8Array(bytes);
}

function aes(key: string) {
  return crypto.subtle.importKey('raw', unb64(key), 'AES-GCM', false, ['encrypt', 'decrypt']);
}

export async function seal(key: string, label: string, bytes: Uint8Array) {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const result = await crypto.subtle.encrypt(
    { name: 'AES-GCM', iv, additionalData: encoder.encode(label) },
    await aes(key),
    input(bytes),
  );
  const frame = new Uint8Array(iv.length + result.byteLength);
  frame.set(iv);
  frame.set(new Uint8Array(result), iv.length);
  return b64(frame);
}

export async function open(key: string | CryptoKey, label: string, blob: string) {
  const frame = unb64(blob);
  const raw = await crypto.subtle.decrypt(
    { name: 'AES-GCM', iv: frame.subarray(0, 12), additionalData: encoder.encode(label) },
    typeof key === 'string' ? await aes(key) : key,
    frame.subarray(12),
  );
  return new Uint8Array(raw);
}

export function pack(key: string, label: string, value: unknown) {
  return seal(key, label, encoder.encode(JSON.stringify(value)));
}

export async function unpack<T = any>(key: string | CryptoKey, label: string, blob: string): Promise<T> {
  return JSON.parse(decoder.decode(await open(key, label, blob)));
}

export async function digest(data: Uint8Array) {
  return hex(new Uint8Array(await crypto.subtle.digest('SHA-256', input(data))));
}
