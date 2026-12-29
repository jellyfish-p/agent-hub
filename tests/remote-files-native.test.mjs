import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { strictClaudeArgs } from '../dist/packages/agents/strictRemote.js';
import { sha } from '../dist/packages/storage/common.js';
import { renameExclusive } from '../dist/packages/storage/remote-rename.js';
import { RemoteFiles } from '../dist/packages/storage/remote.js';

function fixture(t) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'hub-native-')));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const workspace = join(root, 'work');
  mkdirSync(workspace);
  const files = new RemoteFiles(root);
  const binding = { workspace, binding_id: 'a', control_mode: 'workspace' };
  const path = (name) => join(workspace, name);
  const write = (name, text = 'src') => writeFileSync(path(name), text);
  const prepare = (action, args) => files.prepare(binding, 'remote.' + action, args);
  const query = (action, args = {}) => files.query(binding, 'remote.' + action, args);
  const commit = (value) => files.commit(binding, value);
  return { binding, workspace, path, write, prepare, query, commit };
}

test('listing returns sorted stat data, respects depth, hidden names and skips links and Git internals', async (t) => {
  const { binding, path, query, write } = fixture(t);
  binding.control_mode = 'read-only';
  mkdirSync(path('a/b'), { recursive: true });
  mkdirSync(path('.git'));
  write('.git/config');
  write('.hidden');
  write('a.txt');
  write('a/b/c');
  symlinkSync('..', path('outside'));
  const list = (args) => query('list', args);
  const names = async (args) => (await list(args)).entries.map((e) => e.name);
  assert.deepEqual(await names(), ['a', 'a.txt', 'outside']);
  assert.deepEqual(await names({ depth: 2 }), ['a', 'a.txt', 'b', 'outside']);
  const all = await list({ depth: 4, include_hidden: true });
  assert.deepEqual(
    all.entries.map((e) => e.name),
    ['.git', '.hidden', 'a', 'a.txt', 'b', 'c', 'outside'],
  );
  assert.equal(all.entries.at(-1).kind, 'symlink');
  assert.equal(all.entries.at(-2).path, path('a/b/c'));
  assert.deepEqual(await names({ path: '.git' }), ['config']);
  const [file] = (await list({ path: 'a.txt' })).entries;
  assert.equal(file.kind, 'file');
  assert.equal(file.size, 3);
  assert.ok(file.mtime > 0);
  for (const args of [
    { depth: 0 },
    { depth: 5 },
    { depth: 1.5 },
    { include_hidden: 'yes' },
    { cursor: -1 },
    { path: 'outside' },
  ])
    await assert.rejects(list(args));
});

test('directory pages fit the frame budget and resume at the first omitted entry', async (t) => {
  const { write, query } = fixture(t);
  const names = Array.from({ length: 600 }, (_, i) => String(i) + '-'.repeat(215)).sort();
  for (const name of names) write(name);
  const seen = [];
  let cursor;
  do {
    const page = await query('list', { cursor });
    assert.ok(Buffer.byteLength(JSON.stringify(page)) <= 256 * 1024);
    seen.push(...page.entries.map((e) => e.name));
    cursor = page.next_cursor;
    if (cursor) assert.equal(cursor, seen.length);
    else assert.ok(page.entries.length < names.length);
  } while (cursor);
  assert.deepEqual(seen, names);
});

test('mkdir runs only at commit and rechecks ancestors after approval', (t) => {
  const { path, prepare, commit } = fixture(t);
  const write = (name, mkdir) => prepare('write', { path: name, content: 'ok', mkdir });
  assert.throws(() => write('missing/child'));
  assert.throws(() => write('missing/child', false));
  const pending = write('new/sub/file', true);
  assert(!existsSync(path('new')));
  commit(pending);
  assert.equal(readFileSync(path('new/sub/file'), 'utf8'), 'ok');
  const redirected = write('alias/escape/file', true);
  symlinkSync('..', path('alias'));
  assert.throws(() => commit(redirected), /outside workspace/);
  assert.throws(() => write('alias/escape/file', true), /outside workspace/);
  assert(!existsSync(path('../escape')));
  assert.throws(() => write('alias/work/nested/file', true), /outside workspace/);
});

test('delete revalidates file versions and only removes explicitly allowed empty directories', (t) => {
  const { path, prepare, commit, write } = fixture(t);
  const del = (path, args) => prepare('delete', { path, ...args });
  const dir = { allow_empty_dir: true };
  assert.throws(() => del('.', dir), /root/);
  write('src');
  assert.throws(() => del('src', dir), /expected_sha256/);
  assert.throws(() => del('src', { expected_sha256: sha('bad') }), /version_conflict/);
  const pending = del('src', { expected_sha256: sha('src') });
  write('src', 'changed');
  assert.throws(() => commit(pending), /version_conflict/);
  commit(del('src', { expected_sha256: sha('changed') }));
  assert(!existsSync(path('src')));
  mkdirSync(path('empty'));
  assert.throws(() => del('empty'), /allow_empty_dir/);
  const remove = del('empty', dir);
  write('empty/child');
  assert.throws(() => del('empty', dir), /empty/);
  assert.throws(() => commit(remove), /empty/);
  assert(existsSync(path('empty/child')));
  mkdirSync(path('other'));
  commit(del('other', dir));
  assert(!existsSync(path('other')));
});

test('move requires versioned files, exclusive publication, safe parents and fresh destination consent', (t) => {
  const { path, prepare, commit, write } = fixture(t);
  write('src');
  const move = (to, args) => prepare('move', { from: 'src', to, expected_sha256: sha('src'), ...args });
  assert.throws(() => move('b', { expected_sha256: undefined }), /expected_sha256/);
  assert.throws(() => move('b', { expected_sha256: sha('bad') }), /version_conflict/);
  assert.throws(() => move('sub/b'));
  const stale = move('b');
  write('src', 'new');
  assert.throws(() => commit(stale), /version_conflict/);
  write('src');
  const create = move('b');
  write('b', 'dest');
  assert.throws(() => commit(create), /version_conflict/);
  assert.throws(() => move('b'), /version_conflict/);
  assert.throws(() => move('b', { overwrite: true }), /dest_expected_sha256/);
  const replace = { overwrite: true, dest_expected_sha256: sha('dest') };
  const pending = move('b', replace);
  write('b', 'changed');
  assert.throws(() => commit(pending), /version_conflict/);
  assert.throws(() => move('b', replace), /version_conflict/);
  symlinkSync('..', path('link'));
  assert.throws(() => move('link/sub/b', { mkdir: true }), /outside workspace/);
  assert.throws(() => move('b', { from: 'link' }), /outside workspace/);
  const redirect = move('dir/sub/b', { mkdir: true });
  symlinkSync('..', path('dir'));
  assert.throws(() => commit(redirect), /outside workspace/);
  write('b', 'dest');
  commit(move('b', replace));
  assert.equal(readFileSync(path('b'), 'utf8'), 'src');
  assert(!existsSync(path('src')));
  renameSync(path('b'), path('src'));
  commit(move('new/sub/b', { mkdir: true }));
  assert.equal(readFileSync(path('new/sub/b'), 'utf8'), 'src');
  assert(!existsSync(path('src')));
});

test('native exclusive rename keeps both names intact if another writer wins the race', (t) => {
  const { path, write } = fixture(t);
  write('src');
  const source = lstatSync(path('src'), { bigint: true });
  write('dest', 'other');
  assert.throws(() => renameExclusive(path('src'), path('dest'), source), /version_conflict/);
  assert.equal(readFileSync(path('dest'), 'utf8'), 'other');
  assert.equal(readFileSync(path('src'), 'utf8'), 'src');
  renameSync(path('src'), path('old'));
  write('src', 'replacement');
  assert.throws(() => renameExclusive(path('src'), path('new'), source), /version_conflict/);
  assert(!existsSync(path('new')));
});

test('context is bounded UTF-8, excludes symlink instructions even in YOLO, and reaches the strict prompt', async (t) => {
  const { binding, workspace, path, write, query } = fixture(t);
  binding.control_mode = 'yolo';
  write('../private', 'PRIVATE');
  symlinkSync('../private', path('CLAUDE.md'));
  write('AGENTS.md', 'Run tests ' + '🌱'.repeat(2000));
  assert.match((await query('context')).workspace_context, /Run tests/);
  execFileSync('git', ['init', '-q', '-b', 'context-test'], { cwd: workspace });
  for (let i = 0; i < 55; i++) write('item-' + i + '-'.repeat(160));
  const { workspace_context } = await query('context');
  assert.ok(Buffer.byteLength(workspace_context) <= 8192 && workspace_context.isWellFormed());
  assert.ok((workspace_context.match(/item-/g) ?? []).length <= 40);
  assert.match(workspace_context, /context-test/);
  assert.match(workspace_context, /AGENTS.md \(excerpt\)\nRun tests/);
  assert.doesNotMatch(workspace_context, /PRIVATE|\.git|�/);
  write('AGENTS.md', '\x01'.repeat(4096));
  assert(Buffer.byteLength(JSON.stringify(await query('context'))) <= 8192);
  const argv = strictClaudeArgs({
    strict_remote: true,
    supports_steer: true,
    permission_prompt: true,
    permission: 'default',
    images: [],
    remote_mcp: {
      command: process.execPath,
      args: [],
      tools: ['remote_list'],
      target: 'device',
      workspace,
      workspace_context,
    },
  });
  const prompt = argv[argv.indexOf('--append-system-prompt') + 1];
  assert(prompt.endsWith(workspace_context));
  for (const word of [
    'remote_list',
    'mkdir',
    'remote_delete',
    'remote_move',
    'cwd',
    'login_shell',
    'job_input',
    'wait_approval_sec',
    'wait_sec',
  ])
    assert(prompt.includes(word));
});
