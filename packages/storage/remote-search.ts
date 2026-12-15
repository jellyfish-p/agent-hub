import { execFile } from 'node:child_process';
import { statSync } from 'node:fs';
import { basename, dirname } from 'node:path';
import { promisify } from 'node:util';
import { Worker } from 'node:worker_threads';
import { check } from './common.js';
import { filePath, page, type FileArgs, type FileBinding } from './remote-path.js';

const exec = promisify(execFile);
const timeout = 8000;
const maxBuffer = 16 * 1024 ** 2;

function filter(value: unknown) {
  if (value === undefined) return;
  check(
    typeof value === 'string' && value.length > 0 && value.length <= 4096 && !value.includes('\0'),
    'Invalid search expression',
  );
  return value;
}

// Keep regex evaluation off the Workstation event loop even on machines
// without ripgrep. Terminate pathological expressions and overlong scans.
function fallback(cwd: string, target: string, glob?: string, pattern?: string) {
  return new Promise<Buffer>((resolve, reject) => {
    const worker = new Worker(new URL('./remote-scan.js', import.meta.url), {
      workerData: { cwd, target, glob, pattern, maxBuffer },
    });
    const timer = setTimeout(() => {
      reject(Error('Search timed out'));
      void worker.terminate();
    }, timeout);
    worker.once('message', (text: string) => resolve(Buffer.from(text)));
    worker.once('error', reject);
    worker.once('exit', (code) => {
      clearTimeout(timer);
      if (code) reject(Error('Search failed'));
    });
  });
}

export async function search(binding: FileBinding, args: FileArgs) {
  const path = filePath(binding, args.path ?? '.');
  const stat = statSync(path);
  check(stat.isDirectory() || stat.isFile(), 'Expected file or directory');
  const cwd = stat.isDirectory() ? path : dirname(path);
  const target = stat.isDirectory() ? '.' : basename(path);
  const pattern = filter(args.pattern);
  const glob = filter(args.glob);
  const argv = [
    '--no-config',
    '--no-ignore-parent',
    '--no-ignore-global',
    '--hidden',
    '--no-follow',
    '--sort=path',
    ...(glob ? ['--glob=' + glob] : []),
    '--glob=!**/.git/**',
    ...(pattern ? ['--with-filename', '--line-number', '--color=never', '-e', pattern] : ['--files']),
    '--',
    target === '-' ? './-' : target,
  ];
  try {
    const { stdout } = await exec('rg', argv, { cwd, timeout, maxBuffer, encoding: 'buffer' });
    return page(stdout, args.cursor);
  } catch (err) {
    const code = (err as { code?: string | number }).code;
    if (code === 1) return page(Buffer.alloc(0), args.cursor);
    if (code === 'ENOENT') return page(await fallback(cwd, target, glob, pattern), args.cursor);
    throw err;
  }
}
