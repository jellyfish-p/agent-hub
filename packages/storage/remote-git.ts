import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { lstatSync, readFileSync, realpathSync } from 'node:fs';
import { join, relative, resolve, sep } from 'node:path';
import { devNull } from 'node:os';
import { promisify } from 'node:util';
import { check, atomic, load, directory, validId } from './common.js';
import { gitPath, page, type FileArgs, type FileBinding } from './remote-path.js';

const exec = promisify(execFile);

// Run only fixed, read-only Git commands. Ignore inherited repository/config
// overrides, external helpers, optional index refreshes and on-demand fetches.
async function git(workspace: string, ...argv: string[]) {
  const { stdout } = await exec(
    'git',
    [
      '--no-pager',
      '--no-optional-locks',
      '--literal-pathspecs',
      '-c',
      'core.fsmonitor=false',
      '-c',
      'core.hooksPath=' + devNull,
      '-c',
      'core.quotePath=false',
      '-c',
      'protocol.allow=never',
      ...argv,
    ],
    {
      cwd: workspace,
      env: {
        PATH: process.env.PATH,
        LC_ALL: 'C',
        GIT_CONFIG_NOSYSTEM: '1',
        GIT_CONFIG_GLOBAL: devNull,
        GIT_NO_LAZY_FETCH: '1',
        GIT_TERMINAL_PROMPT: '0',
      },
      timeout: 8000,
      maxBuffer: 16 * 1024 * 1024,
      encoding: 'buffer',
    },
  );
  return stdout;
}

// A .git symlink, a copied gitdir file or core.worktree can point Git at
// a sibling project even when every user-supplied path stays inside cwd.
// Accept ordinary parent repositories and verified linked worktrees only.
async function checkTree(workspace: string) {
  const invalid = 'Git metadata is not linked to this workspace';
  const [root, dir, ...extra] = (
    await git(workspace, 'rev-parse', '--show-toplevel', '--absolute-git-dir')
  )
    .toString()
    .trimEnd()
    .split('\n');
  check(
    root &&
      dir &&
      !extra.length &&
      realpathSync(workspace) === workspace &&
      (workspace === root || workspace.startsWith(root + sep)),
    invalid,
  );
  const marker = join(root, '.git');
  const stat = lstatSync(marker, { throwIfNoEntry: false });
  if (stat?.isDirectory()) {
    check(dir === marker, invalid);
    return root;
  }
  const backlink = join(dir, 'gitdir');
  const info = lstatSync(backlink, { throwIfNoEntry: false });
  check(
    stat?.isFile() &&
      info?.isFile() &&
      info.size < 8192 &&
      resolve(dir, readFileSync(backlink, 'utf8').trimEnd()) === marker,
    invalid,
  );
  return root;
}

async function checkFilters(workspace: string) {
  const root = await checkTree(workspace);
  // Even status may invoke a "clean" filter while comparing the working tree.
  const keys = await git(workspace, 'config', '--includes', '--name-only', '-z', '--list');
  check(
    !keys
      .toString()
      .split('\0')
      .some((key) => /^filter\..+\.(clean|smudge|process)$/i.test(key)),
    'External Git filters are unavailable',
  );
  return root;
}

const flags = ['--no-renames', '--ignore-submodules=all'];

function diff(workspace: string, path: string, range: string[]) {
  return git(
    workspace,
    'diff',
    '--no-ext-diff',
    '--no-textconv',
    '--no-color',
    '--relative',
    ...flags,
    ...range,
    '--',
    path,
  );
}

// A partial filename is not a usable path for opening a diff.
function linePage(bytes: Buffer, cursor: unknown) {
  const result = page(bytes, cursor);
  if (result.next_cursor !== undefined && !result.text.endsWith('\n')) {
    const end = bytes.lastIndexOf(10, result.next_cursor - 1) + 1;
    if (end > result.next_cursor - Buffer.byteLength(result.text)) return page(bytes, cursor, end);
  }
  return result;
}

export async function gitQuery(state: string, binding: FileBinding, args: FileArgs) {
  const { workspace } = binding;
  const path = gitPath(binding, args.path ?? '.');
  const mode = args.mode ?? 'status';
  if (mode === 'committed') {
    const record = load(join(state, 'logs', validId(args.job_id) + '.head.json'));
    check(record.workspace === workspace, 'Different workspace');
    const { before, after, limitation, text } = record.delta as Delta;
    let bytes = Buffer.from(text);
    if (args.path !== undefined) {
      check(!before.error && !after.error, 'Commit snapshots unavailable');
      const commits = range(before, after);
      if (commits.length) {
        await checkFilters(workspace);
        bytes = Buffer.from(await diff(workspace, path, commits));
      } else bytes = Buffer.alloc(0);
    }
    return {
      before,
      after,
      limitation,
      ...(args.path === undefined ? linePage(bytes, args.cursor) : page(bytes, args.cursor)),
    };
  }
  check(mode === 'status' || mode === 'diff', 'Invalid Git mode');
  check(args.staged === undefined || typeof args.staged === 'boolean', 'Invalid staged flag');
  const root = await checkFilters(workspace);
  if (mode === 'diff')
    return page(await diff(workspace, path, args.staged ? ['--cached'] : []), args.cursor);
  // -z leaves spaces and quotes untouched, but always reports paths from
  // the repository root. Return names that can be passed directly to diff.
  const status = await git(
    workspace,
    'status',
    '--short',
    '-z',
    '--no-branch',
    '--untracked-files=all',
    ...flags,
    '--',
    path,
  );
  const prefix = root === workspace ? '' : relative(root, workspace) + sep;
  const lines = status
    .toString()
    .split('\0')
    .map((row) => {
      if (!row) return '';
      check(row.startsWith(prefix, 3), 'Git path outside workspace');
      const name = row.slice(3 + prefix.length);
      return row.slice(0, 3) + (/[\r\n]/.test(name) ? JSON.stringify(name) : name);
    });
  return linePage(Buffer.from(lines.join('\n')), args.cursor);
}

export type Head = { commit: string | null; branch: string | null; error?: string };
type Delta = { before: Head; after: Head; text: string; limitation?: string };

async function ref(workspace: string, ...args: string[]) {
  try {
    return (await git(workspace, ...args)).toString().trim();
  } catch (error) {
    if ((error as { code?: number }).code === 1) return null;
    throw error;
  }
}

// A missing Git executable, a non-repo workspace and a failed capture must
// never prevent the job from starting or change its completion status.
export async function head(workspace: string): Promise<Head> {
  try {
    await checkTree(workspace);
    const [commit, branch] = await Promise.all([
      ref(workspace, 'rev-parse', '--verify', '--quiet', 'HEAD'),
      ref(workspace, 'symbolic-ref', '--quiet', 'HEAD'),
    ]);
    check(branch || commit, 'Missing HEAD');
    return { commit, branch: branch?.replace(/^refs\/heads\//, '') ?? null };
  } catch {
    return { commit: null, branch: null, error: 'Git HEAD unavailable' };
  }
}

function range(before: Head, after: Head) {
  if (before.commit === after.commit) return [];
  const hash = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/;
  check(
    after.commit && hash.test(after.commit) && (!before.commit || hash.test(before.commit)),
    'Missing commit',
  );
  // Compute the empty tree ID without writing to the repository.
  const base =
    before.commit ??
    createHash(after.commit.length === 40 ? 'sha1' : 'sha256')
      .update('tree 0\0')
      .digest('hex');
  return [base, after.commit];
}

export async function headDelta(workspace: string, before: Head): Promise<Delta> {
  const after = await head(workspace);
  const delta: Delta = { before, after, text: '' };
  if (before.error || after.error) return { ...delta, limitation: before.error || after.error };
  const notices: string[] = [];
  if (before.branch !== after.branch) notices.push('Branch changed');
  try {
    const commits = range(before, after);
    if (commits.length) {
      if (before.commit && (await ref(workspace, 'merge-base', '--is-ancestor', ...commits)) === null)
        notices.push('Non-linear or rewritten history');
      await checkFilters(workspace);
      delta.text = (
        await diff(workspace, '.', ['--stat', '--stat-width=4200', '--stat-graph-width=48', ...commits])
      ).toString();
    }
  } catch {
    notices.push('Commit changes unavailable');
  }
  if (notices.length) delta.limitation = notices.join('. ');
  return delta;
}

export async function saveHeadDelta(state: string, jobId: string, workspace: string, before: Head) {
  const delta = await headDelta(workspace, before);
  const { after, limitation } = delta;
  try {
    atomic(join(directory(join(state, 'logs')), validId(jobId) + '.head.json'), { workspace, delta });
    return { before, after, limitation };
  } catch {
    return { before, after, limitation: 'Could not save commit changes' };
  }
}
