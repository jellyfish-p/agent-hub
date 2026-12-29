import { lstatSync, readdirSync } from 'node:fs';
import { basename, join, resolve, sep } from 'node:path';
import { check } from './common.js';
import { filePath, number, type FileArgs, type FileBinding } from './remote-path.js';

function entry(path: string) {
  const stat = lstatSync(path);
  const kind = stat.isDirectory()
    ? 'dir'
    : stat.isFile()
      ? 'file'
      : stat.isSymbolicLink()
        ? 'symlink'
        : 'other';
  return { name: basename(path), path, kind, size: stat.size, mtime: stat.mtimeMs };
}

export function list(binding: FileBinding, args: FileArgs) {
  const depth = number(args.depth ?? 1, 1, 4);
  const start = number(args.cursor ?? 0, 0);
  check(
    args.include_hidden === undefined || typeof args.include_hidden === 'boolean',
    'Invalid hidden flag',
  );
  const input = args.path ?? '.';
  const path = filePath(binding, input);
  // Even a full binding must explicitly name an outside directory to list it.
  if (path !== resolve(binding.workspace, String(input)))
    filePath({ ...binding, control_mode: 'read-only' }, path);

  function* walk(dir: string, levels: number): Generator<ReturnType<typeof entry>> {
    check(filePath(binding, dir) === dir, 'Directory changed');
    // Sort a directory's children at "name/" separately from the entry at
    // "name", so e.g. a.txt precedes a/b. Stop walking as soon as a page fills.
    const names: string[] = [];
    for (const child of readdirSync(dir, { withFileTypes: true })) {
      if (!args.include_hidden && child.name.startsWith('.')) continue;
      names.push(child.name);
      if (levels > 1 && child.isDirectory() && child.name !== '.git') names.push(child.name + sep);
    }
    for (const name of names.sort()) {
      const child = join(dir, name);
      if (name.endsWith(sep)) yield* walk(child.slice(0, -1), levels - 1);
      else yield entry(child);
    }
  }

  const root = entry(path);
  const entries = [];
  let index = 0;
  let bytes = Buffer.byteLength(
    JSON.stringify({ path, entries: [], next_cursor: Number.MAX_SAFE_INTEGER }),
  );
  for (const item of root.kind === 'dir' ? walk(path, depth) : [root]) {
    if (index++ < start) continue;
    bytes += Buffer.byteLength(JSON.stringify(item)) + 1;
    if (bytes > 256 * 1024) {
      check(entries.length, 'Entry too large');
      return { path, entries, next_cursor: start + entries.length };
    }
    entries.push(item);
  }
  check(start <= index, 'Invalid page range');
  return { path, entries };
}
