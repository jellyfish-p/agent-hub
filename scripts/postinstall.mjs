import { chmodSync, existsSync, statSync } from 'node:fs';

// node-pty 1.1.0 ships its macOS spawn helper without the executable bit.
if (process.platform === 'darwin') {
  const helper = new URL(
    `../prebuilds/darwin-${process.arch}/spawn-helper`,
    import.meta.resolve('node-pty'),
  );
  if (existsSync(helper)) {
    const mode = statSync(helper).mode;
    if (!(mode & 0o100)) chmodSync(helper, mode | 0o111);
  }
}

// A background npm lifecycle script has no interactive stdin. Never open
// /dev/tty behind npm's back or block unattended installs and upgrades.
if (
  process.env.npm_config_global === 'true' &&
  process.env.npm_command === 'install' &&
  !process.env.CI &&
  process.stdin.isTTY &&
  process.stderr.isTTY
) {
  try {
    const { configFile, setup } = await import('../dist/apps/client/servers.js');
    if (!existsSync(configFile)) await setup(process.env.INIT_CWD);
  } catch {
    console.error('未完成服务端设置。安装后可运行 agent-hub setup。');
  }
}
