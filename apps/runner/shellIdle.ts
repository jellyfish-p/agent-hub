import { execFile } from 'node:child_process';
import { basename } from 'node:path';
import { promisify } from 'node:util';

const run = promisify(execFile);
const minute = 60_000;
const idleLimit = 30 * minute;

// A silent terminal isn't necessarily idle. Require the original shell to be
// asleep in the foreground, with neither child jobs nor other TTY users.
export async function shellIsIdle(pid: number, shell: string) {
  const { stdout } = await run('/bin/ps', ['-ax', '-o', 'pid=,ppid=,pgid=,tpgid=,stat=,tty=,comm='], {
    timeout: 5000,
    maxBuffer: 4 * 1024 ** 2,
  });
  const rows = stdout
    .trim()
    .split('\n')
    .map((line) => line.trim().split(/\s+/, 7));
  const self = String(pid);
  const row = rows.find(([id]) => id === self);
  if (!row || rows.some((r) => r.length < 6)) return false;
  const [, , group, foreground, state, tty, executable] = row;
  const name = basename(shell);
  if (
    group !== self ||
    group !== foreground ||
    !/^[SI]/.test(state) ||
    !executable ||
    basename(executable).replace(/^-/, '') !== name ||
    !/^(?:tty\w+|pts\/\d+)$/.test(tty)
  )
    return false;
  if (rows.some(([id, parent, , , , device]) => id !== self && (parent === self || device === tty)))
    return false;

  // Bash and Zsh return to canonical input for builtins such as `read`,
  // which can otherwise look exactly like an empty prompt in ps.
  const mac = process.platform === 'darwin';
  if (name === 'bash' || name === 'zsh' || (mac && name === 'sh')) {
    const flag = mac ? '-f' : '-F';
    const modes = await run('/bin/stty', [flag, '/dev/' + tty, '-a'], { timeout: 5000 });
    return /(?:^|\s)-icanon\b/.test(modes.stdout);
  }
  return true;
}

export function watchShellIdle(pid: number, shell: string, onIdle: () => void, probe = shellIsIdle) {
  let lastActivity = Date.now();
  let disposed = false;
  let timer = setTimeout(check, minute);
  function activity() {
    lastActivity = Date.now();
  }
  async function check() {
    // Unknown process state must never cause an automatic termination.
    const idle = await probe(pid, shell).catch(() => false);
    if (disposed) return;
    if (!idle) activity();
    const remaining = lastActivity + idleLimit - Date.now();
    if (remaining <= 0) onIdle();
    else timer = setTimeout(check, Math.min(minute, remaining));
  }
  return {
    activity,
    dispose() {
      disposed = true;
      clearTimeout(timer);
    },
  };
}
