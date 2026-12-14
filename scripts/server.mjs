import { cpSync, mkdirSync, rmSync } from 'node:fs';
import { execFileSync } from 'node:child_process';

mkdirSync('bin', { recursive: true });
rmSync('server/web/assets', { recursive: true, force: true });
cpSync('apps/web/dist', 'server/web', { recursive: true });
execFileSync('go', ['build', '-trimpath', '-o', '../bin/agent-hub-server', '.'], {
  cwd: 'server',
  stdio: 'inherit',
});
