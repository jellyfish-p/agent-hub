import { spawn } from 'node-pty';
import type { AgentHooks } from '../../packages/agents/index.js';
import { watchShellIdle } from './shellIdle.js';

export type ShellRequest = { op: 'write'; data: string } | { op: 'resize'; cols: number; rows: number };

export async function runShell(
  spec: { shell: string; cwd: string; cols: number; rows: number },
  hooks: AgentHooks,
  ready: (handle: (request: ShellRequest) => void) => void,
  expire: () => void,
) {
  if (hooks.signal.aborted) return;
  const { shell, cwd, cols, rows } = spec;
  const pty = spawn(shell, ['-i'], { cwd, cols, rows, name: 'xterm-256color' });
  const idle = watchShellIdle(pty.pid, shell, expire);
  let force: NodeJS.Timeout | undefined;
  function close() {
    idle.dispose();
    pty.kill('SIGHUP');
    force = setTimeout(() => pty.kill('SIGKILL'), 4000);
  }
  hooks.signal.addEventListener('abort', close, { once: true });
  const output = pty.onData((data) => {
    idle.activity();
    hooks.emit(data);
  });
  try {
    const exit = new Promise<number>((resolve) => pty.onExit(({ exitCode }) => resolve(exitCode)));
    ready((request) => {
      if (request.op === 'resize') pty.resize(request.cols, request.rows);
      else {
        idle.activity();
        pty.write(request.data);
      }
    });
    hooks.started(pty.pid);
    hooks.publish({ exit_code: await exit });
  } finally {
    idle.dispose();
    clearTimeout(force);
    output.dispose();
    hooks.signal.removeEventListener('abort', close);
  }
}
