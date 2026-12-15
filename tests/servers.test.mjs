import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test from 'node:test';
import { address } from '../dist/apps/client/servers.js';

test('server addresses accept a domain or console URL and require TLS off loopback', () => {
  for (const input of ['hub.example', 'https://HUB.EXAMPLE/', 'wss://hub.example:443/ws'])
    assert.equal(address(input), 'wss://hub.example/ws');
  assert.equal(address('http://[::1]:8765'), 'ws://[::1]:8765/ws');
  assert.equal(address('ws://127.0.0.1:8765/ws'), 'ws://127.0.0.1:8765/ws');
  for (const input of [
    '',
    'http://remote.example',
    'ws://remote.example/ws',
    'https://name:secret@remote.example',
    'https://hub.example/#secret',
    'wss://hub.example/ws?key=x',
    'file:///ws',
    'hub.example/files',
  ])
    assert.throws(() => address(input));
});

test('setup and server edits keep private paths, isolate connections and never retarget credentials', (t) => {
  const home = realpathSync(mkdtempSync(join(tmpdir(), 'hub-setup-')));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const cli = resolve('dist/apps/client/cli.js');
  const config = join(home, '.agent-hub', 'v2', 'servers.json');
  const run = (args, input = '', status = 0) => {
    const res = spawnSync(process.execPath, [cli, ...args], {
      env: { HOME: home },
      cwd: home,
      input,
      encoding: 'utf8',
      timeout: 5000,
    });
    assert.ifError(res.error);
    assert.equal(res.status, status, res.stdout + res.stderr);
    return res.stdout;
  };
  const list = () => JSON.parse(run(['server', 'list']));
  const url = 'wss://one.example/ws';
  run(['setup'], '\n');
  assert(!existsSync(config));
  run(['setup'], 'one.example\n家\n\ny\nhttps://two.example\nwork\n\nn\n');
  assert.deepEqual(list(), [
    { name: '家', url },
    { name: 'work', url: 'wss://two.example/ws' },
  ]);
  assert.equal(statSync(config).mode & 0o777, 0o600);
  run(['server', 'add', 'home', 'https://one.example/'], '', 1);
  run(['server', 'add', 'work', 'new.example'], '', 1);
  run(['init', url, '--computers', 'desk']);
  const profile = join(home, 'vault-v2', 'desk.secret.json');
  const original = readFileSync(profile, 'utf8');
  const options = ['--profile', 'vault-v2/desk.secret.json', '--project', '.'];
  run(['server', 'edit', 'work', ...options], '', 1);
  run(['server', 'edit', '家', ...options]);
  assert.deepEqual(list()[0], { name: '家', url, profile, project: home });
  assert(!readFileSync(config, 'utf8').includes(JSON.parse(original).password));
  run(['server', 'edit', '家', 'other.example', ...options], '', 1);
  assert.equal(list()[0].url, url);
  run(['server', 'edit', '家', 'other.example']);
  assert.equal(list()[0].profile, undefined);
  run(['query', '--server', '家', 'devices'], '', 1);
  run(['server', 'remove', '家']);
  assert.deepEqual(
    list().map((s) => s.name),
    ['work'],
  );
  assert.equal(readFileSync(profile, 'utf8'), original);
});
