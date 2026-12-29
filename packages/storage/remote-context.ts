import { closeSync, constants, fstatSync, openSync, opendirSync, readSync } from 'node:fs';
import { join } from 'node:path';
import { head } from './remote-git.js';
import { filePath, type FileBinding } from './remote-path.js';

function excerpt(path: string) {
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    if (!fstatSync(fd).isFile()) return;
    const bytes = Buffer.alloc(4097);
    const n = readSync(fd, bytes);
    const text = new TextDecoder('utf-8', { fatal: true }).decode(bytes.subarray(0, Math.min(n, 4096)), {
      stream: n > 4096,
    });
    if (text && !text.includes('\0')) return text;
  } finally {
    closeSync(fd);
  }
}

export async function workspaceContext(binding: FileBinding) {
  const root = filePath(binding, '.');
  const names = [];
  const dir = opendirSync(root);
  try {
    while (names.length < 40) {
      const item = dir.readSync();
      if (!item) break;
      if (!item.name.startsWith('.')) names.push(item.name);
    }
  } finally {
    dir.closeSync();
  }
  let instructions = '';
  for (const name of ['CLAUDE.md', 'AGENTS.md']) {
    try {
      const text = excerpt(join(root, name));
      if (text) {
        instructions = '\n' + name + ' (excerpt)\n' + text;
        break;
      }
    } catch {
      // Missing, unreadable, symlinked or invalid UTF-8. Try the next file.
    }
  }
  const { commit, branch } = await head(root);
  const git = branch || commit ? 'Git HEAD ' + JSON.stringify({ branch, commit }) + '\n' : '';
  const fits = (workspace_context: string) =>
    Buffer.byteLength(JSON.stringify({ workspace_context })) <= 8192;
  let summary = Buffer.byteLength(git) < 1024 ? git : '';
  summary += 'Top-level entries';
  // Control characters expand when escaped for the peer response.
  while (!fits(summary + instructions))
    instructions = instructions.slice(0, -256).replace(/[\uD800-\uDBFF]$/, '');
  for (const name of names.sort()) {
    const next = summary + '\n' + JSON.stringify(name);
    if (!fits(next + instructions)) break;
    summary = next;
  }
  return { workspace_context: summary + instructions };
}
