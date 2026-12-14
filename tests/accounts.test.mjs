import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test from 'node:test';
import { credentials, openAccount } from '../dist/packages/protocol/account.js';
import { pack } from '../dist/packages/protocol/index.js';

const url = 'wss://hub.example/ws';
const cli = resolve('dist/apps/client/cli.js');
const digest = (value) => createHash('sha256').update(value).digest('hex');

function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(), 'hub-accounts-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const vault = join(dir, 'vault');
  const path = (name) => join(vault, name);
  const read = (name) => readFileSync(path(name), 'utf8');
  const profile = (name) => JSON.parse(read(name + '.secret.json'));
  const snapshot = () =>
    readdirSync(vault)
      .sort()
      .map((f) => [f, digest(read(f))]);
  const run = (args, success = true) => {
    const result = spawnSync(process.execPath, [cli, ...args], { encoding: 'utf8', cwd: dir });
    assert.ifError(result.error);
    assert.equal(result.status, success ? 0 : 1, args.join(' '));
    const output = result.stdout + result.stderr;
    assert(!output.includes('ah2.'), 'CLI must not print account keys');
    return output;
  };
  const account = (action, name, success) => run(['account', action, name, '--vault', vault], success);
  const init = run(['init', url, '--out', vault, '--computers', 'a', 'b', '--accounts', 'alice', 'bob']);

  async function unlock(name, output) {
    const key = read(name + '.key').trim();
    const auth = await credentials(key, url);
    const row = profile('server').devices[name];
    assert.equal(auth.name, name);
    assert.notEqual(auth.password, auth.wrap);
    assert.equal(row.kind, 'remote');
    assert.equal(row.digest, digest(auth.password));
    const plain = await openAccount(auth, row.box);
    const a = profile('a');
    const b = profile('b');
    assert.deepEqual(plain, {
      name,
      library: a.library,
      peers: { a: a.peers[name], b: b.peers[name] },
    });
    assert.equal(a.library, b.library);
    assert.notEqual(plain.peers.a, plain.peers.b);
    const exposed = read('server.secret.json') + output;
    for (const value of [
      key.split('.')[2],
      auth.password,
      auth.wrap,
      a.library,
      a.password,
      b.password,
      ...Object.values(a.peers),
      ...Object.values(b.peers),
    ]) {
      assert(!exposed.includes(value), 'Found a plaintext secret in the relay profile or CLI output');
    }
    return { key, auth, row, plain };
  }
  return { vault, path, profile, snapshot, run, account, init, unlock };
}

test('init creates private per-account keys and binds each encrypted profile to its name and relay', async (t) => {
  const { vault, path, init, unlock } = fixture(t);
  const files = ['a.secret.json', 'alice.key', 'b.secret.json', 'bob.key', 'server.secret.json'];
  assert.deepEqual(readdirSync(vault).sort(), files);
  if (process.platform !== 'win32') {
    assert.equal(statSync(vault).mode & 0o777, 0o700);
    for (const name of files) assert.equal(statSync(path(name)).mode & 0o777, 0o600);
  }
  const alice = await unlock('alice', init);
  const bob = await unlock('bob', init);
  assert.notEqual(alice.plain.peers.a, bob.plain.peers.a);
  await assert.rejects(openAccount(alice.auth, bob.row.box));
  const aliases = [
    await credentials(alice.key, 'wss://other.example/ws'),
    await credentials(alice.key, 'wss://hub.example:9443/ws'),
    await credentials(alice.key.replace('.alice.', '.bob.'), url),
  ];
  for (const other of aliases) {
    assert.notEqual(digest(other.password), alice.row.digest);
    await assert.rejects(openAccount(other, alice.row.box));
  }
  const changed = Buffer.from(alice.row.box, 'base64');
  changed[changed.length - 1] ^= 1;
  await assert.rejects(openAccount(alice.auth, changed.toString('base64')));
  const mismatch = await pack(alice.auth.wrap, alice.auth.label, bob.plain);
  await assert.rejects(openAccount(alice.auth, mismatch));
  await assert.rejects(credentials('not-a-key', url));
  // The last two bits of this base64url character are unused. Reject alternate spellings.
  await assert.rejects(credentials('ah2.alice.' + 'A'.repeat(42) + 'B', url));
});

test('add, rotate and revoke change only the intended Web identity', async (t) => {
  const { account, unlock, profile, path, init } = fixture(t);
  const alice = await unlock('alice', init);
  const added = await unlock('ops', account('add', 'ops'));
  const before = [profile('a'), profile('b')];
  const rotated = await unlock('ops', account('rotate', 'ops'));
  assert.notEqual(rotated.row.digest, added.row.digest);
  assert.notEqual(rotated.key, added.key);
  assert.deepEqual(rotated.plain, added.plain);
  assert.deepEqual([profile('a'), profile('b')], before);
  await assert.rejects(openAccount(added.auth, rotated.row.box));
  account('revoke', 'ops');
  assert(!existsSync(path('ops.key')));
  assert(!Object.hasOwn(profile('server').devices, 'ops'));
  account('rotate', 'ops', false);
  const replacement = await unlock('ops', account('add', 'ops'));
  assert.notEqual(replacement.plain.peers.a, rotated.plain.peers.a);
  assert.notEqual(replacement.plain.peers.b, rotated.plain.peers.b);
  assert.deepEqual((await unlock('alice', '')).row, alice.row);
});

test('invalid account names, collisions and missing bindings leave the vault unchanged', (t) => {
  const { account, profile, path, snapshot, run, vault } = fixture(t);
  const original = snapshot();
  for (const name of ['../alice', 'Upper', 'server', 'prototype', 'constructor', 'a', 'alice'])
    account('add', name, false);
  account('revoke', 'b', false);
  run(['init', url, '--out', vault + '-2', '--computers', 'a', '--accounts', 'a'], false);
  assert(!existsSync(vault + '-2'));
  assert.deepEqual(snapshot(), original);
  const host = profile('b');
  const wrong = randomBytes(32).toString('base64');
  for (const change of [
    { name: 'a' },
    { url: 'wss://other.example/ws' },
    { password: wrong },
    { library: wrong },
    { kind: 'remote' },
  ]) {
    writeFileSync(path('b.secret.json'), JSON.stringify({ ...host, ...change }));
    const before = snapshot();
    account('add', 'ops', false);
    assert.deepEqual(snapshot(), before);
  }
  delete host.peers.alice;
  writeFileSync(path('b.secret.json'), JSON.stringify(host));
  const before = snapshot();
  account('rotate', 'alice', false);
  assert.deepEqual(snapshot(), before);
});
