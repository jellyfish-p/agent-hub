import { execFile } from 'node:child_process';
import { devNull } from 'node:os';
import { promisify } from 'node:util';
import { check } from './common.js';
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

async function checkFilters(workspace: string) {
  // Even status may invoke a "clean" filter while comparing the working tree.
  const keys = await git(workspace, 'config', '--includes', '--name-only', '-z', '--list');
  check(
    !keys
      .toString()
      .split('\0')
      .some((key) => /^filter\..+\.(clean|smudge|process)$/i.test(key)),
    'External Git filters are unavailable',
  );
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

export async function gitQuery(binding: FileBinding, args: FileArgs) {
  const { workspace } = binding;
  const path = gitPath(binding, args.path ?? '.');
  const mode = args.mode ?? 'status';
  check(mode === 'status' || mode === 'diff', 'Invalid Git mode');
  check(args.staged === undefined || typeof args.staged === 'boolean', 'Invalid staged flag');
  await checkFilters(workspace);
  const bytes =
    mode === 'status'
      ? await git(workspace, 'status', '--porcelain', '--untracked-files=all', ...flags, '--', path)
      : await diff(workspace, path, args.staged ? ['--cached'] : []);
  return page(bytes, args.cursor);
}
