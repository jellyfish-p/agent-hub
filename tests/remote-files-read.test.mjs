import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import sharp from 'sharp';
import { CHUNK, pack } from '../dist/packages/protocol/index.js';
import { sha } from '../dist/packages/storage/common.js';
import { RemoteFiles } from '../dist/packages/storage/remote.js';

function fixture(t) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'hub-files-')));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const workspace = join(root, 'project');
  mkdirSync(workspace);
  const binding = { binding_id: 'one', workspace, control_mode: 'read-only' };
  const files = new RemoteFiles(root);
  const read = (path, args = {}) => files.query(binding, 'remote.read', { path, ...args });
  const write = (path, data) => writeFileSync(join(workspace, path), data);
  return { read, write, workspace, binding };
}

test('versioned line reads preserve exact text and byte cursors across long Unicode and escaped pages', async (t) => {
  const { read, write } = fixture(t);
  write('x', '');
  assert.equal((await read('x')).total_lines, 0);
  const source = 'first\r\n次行\n' + '🍜'.repeat(90000) + '\n' + '\x01'.repeat(260000);
  write('x', source);
  const a = await read('x', { line: 2, limit: 1 });
  assert.equal(a.text, '次行\n');
  assert.equal(a.total_lines, 4);
  assert.equal(a.sha256, sha(source));
  await assert.rejects(read('x', { cursor: a.next_cursor + 1 }), /cursor/);
  let text = a.text;
  let cursor = a.next_cursor;
  while (cursor !== undefined) {
    const res = await read('x', { cursor, expected_sha256: a.sha256 });
    assert.ok(Buffer.byteLength(res.text) <= 256 * 1024);
    assert.ok((await pack(Buffer.alloc(32).toString('base64'), 'reply', { value: res })).length <= 1e6);
    text += res.text;
    cursor = res.next_cursor;
  }
  assert.equal('first\r\n' + text, source);
  write('x', 'changed');
  await assert.rejects(read('x', { expected_sha256: a.sha256 }), /version_conflict/);
});

test('workspace reads resolve symlinks and reject adjacent projects except in full and YOLO', async (t) => {
  const { read, write, workspace, binding } = fixture(t);
  write('../secret', 'other');
  symlinkSync('../secret', join(workspace, 'link'));
  for (const mode of ['read-only', 'workspace']) {
    binding.control_mode = mode;
    await assert.rejects(read('../secret'), /outside workspace/);
    await assert.rejects(read('link'), /outside workspace/);
  }
  for (const mode of ['full', 'yolo']) {
    binding.control_mode = mode;
    assert.equal((await read('link')).text, 'other');
  }
});

test('image chunks are versioned, correctly sized and inline only through 4 MiB', async (t) => {
  const { read, write } = fixture(t);
  const png = await sharp({ create: { width: 1, height: 1, channels: 3, background: 'blue' } })
    .png()
    .toBuffer();
  const max = 4 * 1024 ** 2;
  for (const size of [CHUNK, CHUNK + 1, max, max + 1]) {
    const bytes = Buffer.alloc(size);
    png.copy(bytes);
    write('p.png', bytes);
    const meta = await read('p.png');
    assert.equal(meta.image, 'png');
    assert.equal(meta.size, size);
    assert.equal(meta.sha256, sha(bytes));
    assert.equal(meta.data, undefined);
    const chunk = (offset) => read('p.png', { offset, expected_sha256: meta.sha256 });
    if (size > max) {
      assert.equal(meta.oversized, true);
      await assert.rejects(chunk(0), /oversized/);
      continue;
    }
    await assert.rejects(chunk(1), /offset/);
    const blocks = [];
    for (let i = 0; i < size; i += CHUNK) {
      const block = await chunk(i);
      blocks.push(Buffer.from(block.data, 'base64'));
      assert.equal(blocks.at(-1).length, Math.min(CHUNK, size - i));
    }
    assert.deepEqual(Buffer.concat(blocks), bytes);
    if (size === max) assert.equal(blocks.length, 11);
    write('p.png', png);
    await assert.rejects(chunk(0), /version_conflict/);
  }
  write('p.png', 'invalid');
  await assert.rejects(read('p.png'), /image type/);
});

test('glob and grep stay in the workspace, page large matches and work without rg', async (t) => {
  const { workspace, binding, write } = fixture(t);
  const files = new RemoteFiles(workspace);
  const query = (args) => files.query(binding, 'remote.search', args);
  mkdirSync(join(workspace, 'dir'));
  write('dir/a.ts', 'first\nfindthis 中文\n');
  write('dir/b.js', 'findthis js');
  write('../other.ts', 'findthis outside');
  symlinkSync('../other.ts', join(workspace, 'link.ts'));
  const path = process.env.PATH;
  t.after(() => {
    process.env.PATH = path;
  });
  for (const mode of ['system', 'node']) {
    if (mode === 'node') process.env.PATH = '';
    const glob = await query({ glob: '*.ts' });
    assert.match(glob.text, /dir\/a.ts/);
    assert.doesNotMatch(glob.text, /other|link|b.js/);
    const grep = await query({ glob: '*.ts', pattern: '^findthis' });
    assert.match(grep.text, /a.ts:2:findthis 中文/);
    assert.doesNotMatch(grep.text, /outside|b.js/);
    assert.equal((await query({ pattern: 'nonexistent' })).text, '');
    await assert.rejects(query({ path: 'link.ts' }), /outside workspace/);
    write('big', '汉'.repeat(100000));
    const first = await query({ path: 'big', pattern: '汉' });
    assert.ok(first.next_cursor);
    const second = await query({ path: 'big', pattern: '汉', cursor: first.next_cursor });
    assert.ok((first.text + second.text).includes('汉'.repeat(100000)));
  }
});
