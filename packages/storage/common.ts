import { createHash } from 'node:crypto';
import { writeFileSync, readFileSync, renameSync, mkdirSync, lstatSync } from 'node:fs';
import { id } from '../protocol/index.js';

export function check(test: unknown, message: string): asserts test {
  if (!test) throw new Error(message);
}

export function validId(value: unknown): string {
  check(typeof value === 'string' && /^[0-9a-f]{32}$/.test(value), 'Invalid ID');
  return value;
}

export function errorText(error: unknown) {
  return (error instanceof Error ? error.message : String(error)).slice(0, 400);
}

export const sha = (bytes: string | Uint8Array) => createHash('sha256').update(bytes).digest('hex');
export const load = (path: string) => JSON.parse(readFileSync(path, 'utf8'));
export function atomic(path: string, data: unknown) {
  const tmp = path + '.' + id();
  writeFileSync(tmp, JSON.stringify(data), { mode: 0o600, flag: 'wx', flush: true });
  renameSync(tmp, path);
}

export function directory(path: string) {
  mkdirSync(path, { recursive: true, mode: 0o700 });
  check(lstatSync(path).isDirectory(), 'Expected a directory, not a symlink');
  return path;
}
