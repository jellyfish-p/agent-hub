import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, readdirSync } from 'node:fs';
import { isAbsolute, join, resolve } from 'node:path';
import { spawn } from 'node-pty';

// test-release.sh owns this temporary prefix and removes it after the image test.
const [tarball, prefix] = process.argv.slice(2);
assert(tarball && prefix && isAbsolute(prefix) && !readdirSync(prefix).length);
const env = { HOME: join(prefix, 'home'), PATH: process.env.PATH, LANG: 'en_US.UTF-8' };
mkdirSync(env.HOME);

async function terminal(command, args, options, questions = []) {
  const term = spawn(command, args, { ...options, cols: 150 });
  let output = '';
  term.onData((chunk) => {
    output += chunk;
    if (questions.length && output.includes(questions[0][0])) {
      const [, answer] = questions.shift();
      term.write(answer + '\r');
    }
  });
  const timer = setTimeout(() => term.kill(), questions.length ? 180000 : 5000);
  const { exitCode, signal } = await new Promise((done) => term.onExit(done));
  clearTimeout(timer);
  assert(!signal && exitCode === 0 && !questions.length, output.slice(-3000));
  return output;
}

await terminal(
  'npm',
  [
    'install',
    '-g',
    '--foreground-scripts',
    '--prefix',
    prefix,
    '--omit=dev',
    '--no-audit',
    '--no-fund',
    '--no-progress',
    resolve(tarball),
  ],
  { cwd: prefix, env },
  [
    ['服务端地址', 'https://relay.example.com'],
    ['服务端名称', 'test'],
    ['电脑配对文件', ''],
    ['继续添加', 'n'],
  ],
);

const cli = join(prefix, 'bin/agent-hub');
function servers(environment = env) {
  return JSON.parse(
    execFileSync(cli, ['server', 'list'], { cwd: prefix, env: environment, timeout: 5000 }),
  );
}
const configured = servers();
assert.equal(configured.length, 1);
assert.equal(configured[0].name, 'test');
assert.equal(configured[0].url, 'wss://relay.example.com/ws');

// Replay only the installed lifecycle hook for upgrades and unattended installs.
const cwd = join(prefix, 'lib/node_modules/@jellyfish-p/agent-hub');
const hook = ['scripts/postinstall.mjs'];
const install = { ...env, npm_command: 'install', npm_config_global: 'true', INIT_CWD: prefix };
assert.doesNotMatch(await terminal(process.execPath, hook, { cwd, env: install }), /服务端地址/);
assert.deepEqual(servers(), configured);

const fresh = { ...install, HOME: join(prefix, 'fresh') };
mkdirSync(fresh.HOME);
const result = spawnSync(process.execPath, hook, { cwd, env: fresh, timeout: 5000, encoding: 'utf8' });
assert.equal(result.status, 0, result.stderr);
assert.doesNotMatch(result.stdout + result.stderr, /服务端地址/);
assert.doesNotMatch(
  await terminal(process.execPath, hook, { cwd, env: { ...fresh, CI: 'true' } }),
  /服务端地址/,
);

// First use after a background install must offer the same wizard.
const user = { ...env, HOME: fresh.HOME };
await terminal(cli, [], { cwd: prefix, env: user }, [
  ['服务端地址', 'another.example.com'],
  ['服务端名称', ''],
  ['电脑配对文件', ''],
  ['继续添加', 'n'],
]);
assert.deepEqual(servers(user), [{ name: 'another.example.com', url: 'wss://another.example.com/ws' }]);
