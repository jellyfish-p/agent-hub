import { lstatSync, realpathSync } from 'node:fs';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { check } from './common.js';

export type FileBinding = { binding_id: string; workspace: string; control_mode: string };
export type FileArgs = Record<string, unknown>;

function inside(root: string, path: string) {
  const rel = relative(root, path);
  return !isAbsolute(rel) && rel !== '..' && !rel.startsWith('..' + sep);
}

// For a creation or a deleted Git path, resolve all existing ancestors. A
// dangling symlink is an existing leaf and must fail realpath, even on create.
export function filePath(binding: FileBinding, input: unknown, missing = false) {
  check(typeof input === 'string' && input.length && !input.includes('\0'), 'Invalid path');
  const { workspace, control_mode } = binding;
  check(realpathSync(workspace) === workspace, 'Workspace changed');
  const source = resolve(workspace, input);
  let base = source;
  if (missing) {
    while (!lstatSync(base, { throwIfNoEntry: false })) {
      check(dirname(base) !== base, 'Invalid path');
      base = dirname(base);
    }
  }
  const path = join(realpathSync(base), relative(base, source));
  if (control_mode !== 'full' && control_mode !== 'yolo')
    check(inside(workspace, path), 'Path outside workspace');
  return path;
}

export function gitPath(binding: FileBinding, input: unknown) {
  // Git tracks a symlink as its own entry. Validate the destination, then
  // address the original index path instead of silently diffing the link target.
  check(typeof input === 'string', 'Invalid path');
  filePath({ ...binding, control_mode: 'read-only' }, input, true);
  const path = resolve(binding.workspace, input);
  check(inside(binding.workspace, path), 'Path outside workspace');
  return relative(binding.workspace, path) || '.';
}

export function number(value: unknown, min: number, max = Number.MAX_SAFE_INTEGER) {
  check(
    typeof value === 'number' && Number.isSafeInteger(value) && value >= min && value <= max,
    'Invalid page range',
  );
  return value;
}

// Cursors count bytes even across a split long line. JSON escapes can make a
// 256 KiB page exceed the encrypted frame limit, so measure the encoded page.
export function page(bytes: Buffer, cursor: unknown = 0, end = bytes.length) {
  const start = number(cursor, 0, end);
  check((bytes[start] & 0xc0) !== 0x80, 'Invalid UTF-8 cursor');
  let stop = Math.min(start + 256 * 1024, end);
  for (;;) {
    while ((bytes[stop] & 0xc0) === 0x80) stop--;
    const text = bytes.toString('utf8', start, stop);
    if (Buffer.byteLength(JSON.stringify(text)) <= 640 * 1024)
      return { text, ...(stop < bytes.length && { next_cursor: stop }) };
    stop = start + Math.floor((stop - start) / 2);
  }
}
