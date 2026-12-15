import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, rmSync } from 'node:fs';

// A clean checkout contains only the go:embed placeholder.
if (!existsSync('server/web/index.html')) throw Error('Run pnpm build:server first');

mkdirSync('release', { recursive: true });
for (const GOOS of ['linux', 'darwin', 'windows']) {
  for (const GOARCH of ['amd64', 'arm64']) {
    const target = `${GOOS}-${GOARCH}`;
    const name = GOOS === 'windows' ? 'agent-hub-server.exe' : 'agent-hub-server';
    // Keep the static Linux binaries available for the multi-platform image.
    const dir = `${GOOS === 'linux' ? 'release' : 'bin'}/${target}`;
    const archive = `release/agent-hub-server-${target}`;
    console.log('Building', target);
    mkdirSync(dir, { recursive: true });
    execFileSync('go', ['build', '-trimpath', '-ldflags=-s -w', '-o', `../${dir}/${name}`, '.'], {
      cwd: 'server',
      env: { ...process.env, CGO_ENABLED: '0', GOOS, GOARCH },
      stdio: 'inherit',
    });
    if (GOOS === 'windows') {
      // zip updates existing archives in place, preserving obsolete entries.
      rmSync(archive + '.zip', { force: true });
      execFileSync('zip', ['-qj', archive + '.zip', 'LICENSE', `${dir}/${name}`]);
    } else {
      execFileSync('tar', ['-czf', archive + '.tar.gz', 'LICENSE', '-C', dir, name]);
    }
  }
}
