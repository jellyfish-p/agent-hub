import assert from 'node:assert/strict';
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { CHUNK } from '../dist/packages/protocol/index.js';
import { sha } from '../dist/packages/storage/common.js';
import { RemoteFiles } from '../dist/packages/storage/remote.js';

function fixture(t) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'hub-write-')));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const workspace = join(root, 'project');
  mkdirSync(workspace);
  const binding = { binding_id: 'one', workspace, control_mode: 'workspace' };
  const files = new RemoteFiles(root);
  const write = (args) => files.prepare(binding, 'remote.write', args);
  const edit = (args) => files.prepare(binding, 'remote.edit', args);
  const commit = (frozen) => files.commit(binding, frozen);
  const read = (path) => readFileSync(join(workspace, path), 'utf8');
  return { binding, files, workspace, write, edit, commit, read };
}

test('writes revalidate the binding and path, publish exclusively and preserve executable mode', (t) => {
  const { binding, workspace, write, commit, read } = fixture(t);
  const path = 'x',
    content = 'hello';
  const create = write({ path, content });
  assert.throws(() => read(path), /ENOENT/);
  binding.control_mode = 'read-only';
  assert.throws(() => commit(create), /Read-only/);
  assert.throws(() => write({ path, content }), /Read-only/);
  binding.control_mode = 'workspace';
  assert.equal(commit(create).sha256, sha(content));
  assert.throws(() => commit(create), /version_conflict/);
  assert.throws(() => write({ path, content: 'new' }), /version_conflict/);
  assert.throws(() => write({ path, content, overwrite: true }), /expected_sha256/);
  const pending = write({ path: 'y', content });
  writeFileSync(join(workspace, 'y'), 'external', { mode: 0o755 });
  assert.throws(() => commit(pending), /version_conflict/);
  assert.equal(read('y'), 'external');
  const replace = write({ path: 'y', overwrite: true, expected_sha256: sha('external'), content });
  assert.throws(() => commit({ ...replace, content: 'changed' }), /Write changed/);
  commit(replace);
  assert.equal(statSync(join(workspace, 'y')).mode & 0o777, 0o755);
  assert.equal(read('y'), content);
});

test('symlinks and new paths cannot cross the workspace or redirect an approved write', (t) => {
  const { binding, workspace, write, commit, read } = fixture(t);
  symlinkSync('..', join(workspace, 'outside'));
  assert.throws(() => write({ path: 'outside/file', content: 'x' }), /outside workspace/);
  binding.control_mode = 'yolo';
  commit(write({ path: 'outside/file', content: 'x' }));
  assert.equal(read('../file'), 'x');
  binding.control_mode = 'workspace';
  mkdirSync(join(workspace, 'one'));
  mkdirSync(join(workspace, 'two'));
  const alias = join(workspace, 'alias');
  symlinkSync('one', alias);
  const create = write({ path: 'alias/new', content: 'x' });
  unlinkSync(alias);
  symlinkSync('two', alias);
  assert.throws(() => commit(create), /version_conflict/);
  assert.throws(() => read('two/new'), /ENOENT/);
});

test('edits are unique non-overlapping replacements against one immutable source', (t) => {
  const { workspace, write, edit, commit, read } = fixture(t);
  const path = 'x',
    content = 'aaa one two';
  const { sha256: expected_sha256 } = commit(write({ path, content }));
  const replace = (...old) =>
    edit({ path, expected_sha256, edits: old.map((old_text) => ({ old_text, new_text: 'new' })) });
  assert.throws(() => replace('aa'), /unique/);
  assert.throws(() => replace('one', 'new'), /unique/);
  assert.throws(() => replace('one', 'ne'), /Overlap/);
  assert.equal(read(path), content);
  const ops = [
    { old_text: 'two', new_text: '1' },
    { old_text: 'one', new_text: '$&' },
  ];
  const prepared = edit({ path, expected_sha256, edits: ops });
  ops[0].new_text = 'mutated';
  assert.equal(prepared.edits[0].new_text, '1');
  assert.equal(read(path), content);
  assert.equal(commit(prepared).sha256, sha('aaa $& 1'));
  assert.equal(read(path), 'aaa $& 1');
  const stale = write({ path, content, overwrite: true, expected_sha256: sha('aaa $& 1') });
  writeFileSync(join(workspace, path), 'external');
  assert.throws(() => commit(stale), /version_conflict/);
  assert.equal(read(path), 'external');
});

test('concurrent approved updates through aliases cannot commit the same stale hash twice, even in YOLO', async (t) => {
  const { workspace, write, commit, read, binding } = fixture(t);
  binding.control_mode = 'yolo';
  const { sha256: expected_sha256 } = commit(write({ path: 'x', content: 'a' }));
  symlinkSync('x', join(workspace, 'alias'));
  const writes = ['x', 'alias'].map((path) =>
    write({ path, content: path, overwrite: true, expected_sha256 }),
  );
  const results = await Promise.allSettled(writes.map(async (w) => commit(w)));
  assert.equal(results.filter((r) => r.status === 'fulfilled').length, 1);
  assert.match(results.find((r) => r.status === 'rejected').reason.message, /version_conflict/);
  assert.equal(read('x'), read('alias'));
});

test('an interrupted commit reports its staging path and never blindly deletes a lock', (t) => {
  const { workspace, write, commit, read } = fixture(t);
  const action = write({ path: 'file', content: 'new' });
  const name = '.agent-hub-write-' + sha(action.path).slice(0, 32);
  writeFileSync(join(workspace, name), 'previous');
  assert.throws(() => commit(action), new RegExp('stale lock.*' + name));
  assert.equal(read(name), 'previous');
  assert.throws(() => read('file'), /ENOENT/);
});

test('chunk staging handles lost acknowledgments, enforces binding and requires one final frozen write', async (t) => {
  const { binding, files, read, write, commit } = fixture(t);
  const content = Buffer.from('汉'.repeat(CHUNK / 3) + 'a');
  const query = (args) => files.query(binding, 'remote.upload', args);
  const meta = { size: content.length, sha256: sha(content) };
  const first = { ...meta, offset: 0, data: content.subarray(0, CHUNK).toString('base64') };
  const last = { ...meta, offset: CHUNK, data: content.subarray(CHUNK).toString('base64') };
  assert.deepEqual(await query(first), { offset: CHUNK });
  assert.deepEqual(await query(first), { offset: CHUNK });
  assert.deepEqual(await query(meta), { offset: CHUNK });
  const receipt = await query(last);
  assert.equal(receipt.offset, content.length);
  assert.deepEqual(await query(last), receipt);
  const request = { path: 'big', upload_id: receipt.upload_id };
  binding.binding_id = 'two';
  assert.throws(() => write(request), /expired/);
  binding.binding_id = 'one';
  const action = write(request);
  assert.equal(action.sha256, meta.sha256);
  assert.throws(() => read('big'), /ENOENT/);
  assert.throws(() => write(request), /expired/);
  commit(action);
  assert.equal(read('big'), content.toString());
});

test('bad chunks and expired transfers discard partial uploads', async (t) => {
  const { binding, files, write } = fixture(t);
  const query = (args) => files.query(binding, 'remote.upload', args);
  const content = Buffer.alloc(CHUNK + 1, 97);
  const meta = { size: content.length, sha256: sha(content) };
  const first = { ...meta, offset: 0, data: content.subarray(0, CHUNK).toString('base64') };
  const last = { ...meta, offset: CHUNK, data: 'YQ==' };
  binding.control_mode = 'read-only';
  await assert.rejects(query(first), /Read-only/);
  binding.control_mode = 'workspace';
  await query(first);
  await assert.rejects(query({ ...last, data: 'Yg==' }), /SHA-256/);
  assert.deepEqual(await query(meta), { offset: 0 });
  await assert.rejects(query({ ...first, data: 'YQ==' }), /length/);
  await assert.rejects(query(last), /first chunk/);
  t.mock.timers.enable({ apis: ['setTimeout'] });
  await query(first);
  const { upload_id } = await query(last);
  t.mock.timers.tick(5 * 60 * 1000);
  assert.throws(() => write({ path: 'expired', upload_id }), /expired/);
});
