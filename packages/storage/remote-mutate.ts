import { closeSync, lstatSync, readdirSync, renameSync, rmdirSync, unlinkSync } from 'node:fs';
import { resolve } from 'node:path';
import { check, sha } from './common.js';
import { filePath, type FileArgs, type FileBinding } from './remote-path.js';
import { renameExclusive } from './remote-rename.js';
import { regularFile } from './remote-read.js';
import { checkParent, creationPath, lockPath, writable } from './remote-write.js';

function target(binding: FileBinding, input: string, destination?: { mkdir?: unknown }) {
  const path = destination ? creationPath(binding, input, destination.mkdir) : filePath(binding, input);
  const leaf = lstatSync(resolve(binding.workspace, input), { throwIfNoEntry: false });
  check(!leaf?.isSymbolicLink(), 'Expected a regular file or directory');
  check(path !== binding.workspace, 'Cannot remove workspace root');
  return path;
}

function version(path: string, expected: unknown, key = 'expected_sha256') {
  check(typeof expected === 'string' && /^[a-f0-9]{64}$/i.test(expected), 'Missing ' + key);
  check(lstatSync(path, { throwIfNoEntry: false })?.isFile(), 'version_conflict');
  const digest = sha(regularFile(path).bytes);
  check(digest === expected.toLowerCase(), 'version_conflict');
  return digest;
}

function differentFiles(from: string, to: string) {
  const src = lstatSync(from, { bigint: true });
  const dest = lstatSync(to, { bigint: true });
  check(src.dev !== dest.dev || src.ino !== dest.ino, 'Same source and destination');
}

function emptyDirectory(path: string) {
  check(lstatSync(path).isDirectory() && readdirSync(path).length === 0, 'Expected empty directory');
}

export function prepareDelete(binding: FileBinding, args: FileArgs) {
  writable(binding);
  check(typeof args.path === 'string', 'Invalid path');
  check(
    args.allow_empty_dir === undefined || typeof args.allow_empty_dir === 'boolean',
    'Invalid allow_empty_dir',
  );
  const path = target(binding, args.path);
  const directory = lstatSync(path).isDirectory();
  if (directory) {
    check(args.allow_empty_dir === true, 'Directory requires allow_empty_dir');
    emptyDirectory(path);
  }
  return Object.freeze({
    binding_id: binding.binding_id,
    action: 'remote.delete' as const,
    requested_path: args.path,
    path,
    allow_empty_dir: directory,
    expected_sha256: directory ? undefined : version(path, args.expected_sha256),
  });
}

export function prepareMove(binding: FileBinding, args: FileArgs) {
  writable(binding);
  check(typeof args.from === 'string' && typeof args.to === 'string', 'Invalid move paths');
  check(args.overwrite === undefined || typeof args.overwrite === 'boolean', 'Invalid overwrite flag');
  const from = target(binding, args.from);
  const to = target(binding, args.to, { mkdir: args.mkdir });
  check(from !== to, 'Same source and destination');
  const expected_sha256 = version(from, args.expected_sha256);
  checkParent(binding, to, args.mkdir);
  const overwrite = args.overwrite === true;
  const dest = lstatSync(to, { throwIfNoEntry: false });
  if (!overwrite) check(!dest && args.dest_expected_sha256 === undefined, 'version_conflict');
  const dest_expected_sha256 = overwrite
    ? version(to, args.dest_expected_sha256, 'dest_expected_sha256')
    : undefined;
  if (dest) differentFiles(from, to);
  return Object.freeze({
    binding_id: binding.binding_id,
    action: 'remote.move' as const,
    requested_from: args.from,
    requested_to: args.to,
    from,
    to,
    expected_sha256,
    overwrite,
    dest_expected_sha256,
    mkdir: args.mkdir === true,
  });
}

export type FrozenMutation = ReturnType<typeof prepareDelete | typeof prepareMove>;

function locked<T>(path: string, commit: () => T) {
  const { tmp, fd } = lockPath(path);
  try {
    closeSync(fd);
    return commit();
  } finally {
    unlinkSync(tmp);
  }
}

export function commitMutation(binding: FileBinding, frozen: FrozenMutation) {
  writable(binding);
  check(binding.binding_id === frozen.binding_id, 'Mismatched binding');
  if (frozen.action === 'remote.delete') {
    const { path, requested_path, expected_sha256, allow_empty_dir } = frozen;
    check(target(binding, requested_path) === path, 'version_conflict');
    return locked(path, () => {
      check(target(binding, requested_path) === path, 'version_conflict');
      if (allow_empty_dir) {
        emptyDirectory(path);
        rmdirSync(path);
      } else {
        version(path, expected_sha256);
        unlinkSync(path);
      }
      return { path, deleted: true };
    });
  }
  const { from, to, requested_from, requested_to, expected_sha256, dest_expected_sha256 } = frozen;
  const verifyPaths = () =>
    check(
      target(binding, requested_from) === from && target(binding, requested_to, frozen) === to,
      'version_conflict',
    );
  verifyPaths();
  return locked(from, () => {
    const source = lstatSync(from, { bigint: true });
    version(from, expected_sha256);
    checkParent(binding, to, frozen.mkdir, true);
    verifyPaths();
    return locked(to, () => {
      verifyPaths();
      if (frozen.overwrite) {
        version(to, dest_expected_sha256, 'dest_expected_sha256');
        verifyPaths();
        differentFiles(from, to);
        renameSync(from, to);
      } else {
        check(!lstatSync(to, { throwIfNoEntry: false }), 'version_conflict');
        renameExclusive(from, to, source);
      }
      return { from, to, sha256: expected_sha256 };
    });
  });
}
