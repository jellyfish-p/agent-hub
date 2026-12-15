import {
  closeSync,
  fchmodSync,
  fsyncSync,
  linkSync,
  lstatSync,
  openSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { dirname, join } from 'node:path';
import { MAX_FILE } from '../protocol/index.js';
import { check, sha } from './common.js';
import { filePath, type FileBinding, type FileArgs } from './remote-path.js';
import { regularFile } from './remote-read.js';

type Edit = { old_text: string; new_text: string };
export type FrozenWrite = Readonly<{
  binding_id: string;
  action: 'remote.write' | 'remote.edit';
  requested_path: string;
  path: string;
  expected_sha256?: string;
  edits?: readonly Edit[];
  content: string;
  sha256: string;
}>;

export function writable(binding: FileBinding) {
  check(['workspace', 'full', 'yolo'].includes(binding.control_mode), 'Read-only binding');
}

function text(value: unknown) {
  check(
    typeof value === 'string' && !value.includes('\0') && Buffer.from(value).toString() === value,
    'Expected UTF-8 text',
  );
  return value;
}

// Resolve every match against the same version. A preceding edit cannot add a
// second occurrence or turn an invalid later edit into a valid replacement.
function replace(source: string, input: unknown) {
  check(Array.isArray(input) && input.length && input.length <= 128, 'Expected 1 to 128 edits');
  const edits = input.map((item) =>
    Object.freeze({
      old_text: text(item?.old_text),
      new_text: text(item?.new_text),
    }),
  );
  const ordered = edits
    .map(({ old_text, new_text }) => {
      const start = source.indexOf(old_text);
      check(
        old_text && start !== -1 && source.indexOf(old_text, start + 1) === -1,
        'Expected one unique match',
      );
      return { start, end: start + old_text.length, new_text };
    })
    .sort((a, b) => a.start - b.start);
  const parts = [];
  let cursor = 0;
  for (const { start, end, new_text } of ordered) {
    check(start >= cursor, 'Overlapping edits');
    parts.push(source.slice(cursor, start), new_text);
    cursor = end;
  }
  parts.push(source.slice(cursor));
  return { content: parts.join(''), edits: Object.freeze(edits) };
}

export function prepareWrite(binding: FileBinding, action: string, args: FileArgs): FrozenWrite {
  writable(binding);
  check(action === 'remote.write' || action === 'remote.edit', 'Invalid write action');
  check(typeof args.path === 'string', 'Invalid path');
  const path = filePath(binding, args.path, true);
  check(statSync(dirname(path)).isDirectory(), 'Parent must be a directory');
  const base = { binding_id: binding.binding_id, requested_path: args.path, path };
  if (action === 'remote.write')
    check(args.overwrite === undefined || typeof args.overwrite === 'boolean', 'Invalid overwrite flag');
  const existing = action === 'remote.edit' || args.overwrite === true;
  const expected_sha256 = args.expected_sha256;
  if (!existing) {
    check(expected_sha256 === undefined, 'Use overwrite=true to replace a file');
    check(!lstatSync(path, { throwIfNoEntry: false }), 'version_conflict');
  } else {
    check(
      typeof expected_sha256 === 'string' && /^[a-f0-9]{64}$/.test(expected_sha256),
      'Missing expected_sha256',
    );
    check(lstatSync(path, { throwIfNoEntry: false })?.isFile(), 'version_conflict');
    const { bytes } = regularFile(path);
    check(sha(bytes) === expected_sha256, 'version_conflict');
    if (action === 'remote.edit') {
      const source = bytes.toString();
      check(!source.includes('\0') && Buffer.from(source).equals(bytes), 'Expected UTF-8 text');
      const { content, edits } = replace(source, args.edits);
      check(Buffer.byteLength(content) <= MAX_FILE, 'File too large');
      return Object.freeze({ ...base, action, expected_sha256, edits, content, sha256: sha(content) });
    }
  }
  check(action === 'remote.write', 'Invalid write');
  const content = text(args.content);
  check(Buffer.byteLength(content) <= MAX_FILE, 'File too large');
  return Object.freeze({ ...base, action, expected_sha256, content, sha256: sha(content) });
}

function conflict(error: unknown): never {
  if ((error as NodeJS.ErrnoException).code === 'EEXIST') throw Error('version_conflict');
  throw error;
}

export function commitWrite(binding: FileBinding, frozen: FrozenWrite) {
  writable(binding);
  const { path, requested_path, expected_sha256, content, sha256 } = frozen;
  check(binding.binding_id === frozen.binding_id && sha(content) === sha256, 'Write changed');
  check(filePath(binding, requested_path, true) === path, 'version_conflict');
  // The exclusive staging file doubles as a per-real-path lock across Worker
  // processes. Hold it only for this synchronous commit, never for approval.
  const tmp = join(dirname(path), '.agent-hub-write-' + sha(path).slice(0, 32));
  let fd;
  try {
    fd = openSync(tmp, 'wx', 0o600);
  } catch (error) {
    // A crashed process can leave the staging file behind. Never remove it
    // automatically because a different Hub process could still own it.
    if ((error as NodeJS.ErrnoException).code === 'EEXIST')
      throw Error(
        'version_conflict. Check for an active Hub write before removing a stale lock at ' + tmp,
        { cause: error },
      );
    throw error;
  }
  let renamed = false;
  try {
    try {
      writeFileSync(fd, content);
      fsyncSync(fd);
      check(filePath(binding, requested_path, true) === path, 'version_conflict');
      if (expected_sha256) {
        check(lstatSync(path, { throwIfNoEntry: false })?.isFile(), 'version_conflict');
        const { bytes, mode } = regularFile(path);
        check(sha(bytes) === expected_sha256, 'version_conflict');
        fchmodSync(fd, mode);
      }
    } finally {
      closeSync(fd);
    }
    if (expected_sha256) {
      renameSync(tmp, path);
      renamed = true;
    } else {
      // Atomic exclusive publication, even if an external editor just created it.
      linkSync(tmp, path);
    }
  } catch (error) {
    conflict(error);
  } finally {
    if (!renamed) unlinkSync(tmp);
  }
  return { path, sha256, size: Buffer.byteLength(content) };
}
