import assert from 'node:assert/strict';
import { createDecipheriv, randomBytes } from 'node:crypto';
import test from 'node:test';

import { CHUNK, digest, id, pack, unpack } from '../dist/packages/protocol/index.js';
import { Remote } from '../dist/packages/protocol/remote.js';

function profile() {
  return {
    name: 'web',
    library: randomBytes(32).toString('base64'),
    peers: { laptop: randomBytes(32).toString('base64') },
  };
}

// Decode independently of the Web Crypto helper. The a2 wire format
// prefixes a 12-byte nonce and appends a 16-byte GCM tag to the ciphertext.
function decrypt(key, label, data) {
  const frame = Buffer.from(data, 'base64');
  const cipher = createDecipheriv('aes-256-gcm', Buffer.from(key, 'base64'), frame.subarray(0, 12));
  cipher.setAAD(Buffer.from(label));
  cipher.setAuthTag(frame.subarray(-16));
  return Buffer.concat([cipher.update(frame.subarray(12, -16)), cipher.final()]);
}

test('a2 binds peer requests and replies to the sender, target, id and direction', async () => {
  const cfg = profile();
  const seen = new Set();
  const remote = new Remote(cfg, async (op, { to, data }, rid) => {
    assert.equal(op, 'peer');
    assert.equal(to, 'laptop');
    assert.match(rid, /^[a-f0-9]{32}$/);
    assert(!seen.has(rid));
    seen.add(rid);
    const label = ['a2', cfg.name, to, rid].join('|');
    const key = cfg.peers[to];
    const req = JSON.parse(decrypt(key, label, data));
    assert.equal(req.action, 'job.read');
    assert(Number.isInteger(req.time));
    assert.deepEqual(req.args, { id: '中文', offset: 8 });
    if (seen.size === 1) return pack(key, label + '|reply', { value: { output: '已收到🌱' } });
    if (seen.size === 2) return pack(key, label + '|reply', { error: 'No such job' });
    return data;
  });
  const read = () => remote.peer('laptop', 'job.read', { id: '中文', offset: 8 });
  assert.deepEqual(await read(), { output: '已收到🌱' });
  await assert.rejects(read, /No such job/);
  await assert.rejects(read, { name: 'OperationError' });
  await assert.rejects(remote.peer('other', 'job.list'), /Unpaired/);
  assert.equal(seen.size, 3);
});

test('uploads resume only on chunk boundaries and reject mismatched receipts', async () => {
  const cfg = profile();
  const data = randomBytes(CHUNK + 7);
  const name = '图片.bin';
  const receipt = {
    id: id(),
    name,
    sha256: await digest(data),
    size: data.length,
    path: '/tmp/test',
    image: false,
  };
  let response = { offset: CHUNK };
  const remote = new Remote(cfg, async (op, frame, rid) => {
    const label = 'a2|web|laptop|' + rid;
    const { action, args } = await unpack(cfg.peers.laptop, label, frame.data);
    assert.equal(action, 'file.put');
    if (args.data) {
      assert.equal(args.offset, CHUNK);
      assert.deepEqual(Buffer.from(args.data, 'base64'), data.subarray(CHUNK));
      response = { offset: data.length, receipt };
    }
    return pack(cfg.peers.laptop, label + '|reply', { value: response });
  });
  const send = () => remote.send('laptop', name, data);
  assert.deepEqual(await send(), receipt);
  response = { offset: 1 };
  await assert.rejects(send, /Invalid file offset/);
  response = { offset: data.length, receipt: { ...receipt, name: 'different.bin' } };
  await assert.rejects(send, /Wrong file receipt/);
});

test('encrypted library verifies every chunk and discards interrupted publications', async () => {
  const cfg = profile();
  const bytes = randomBytes(CHUNK + 17);
  const blocks = new Map();
  let manifest;
  let interrupt = false;
  const remote = new Remote(cfg, async (op, { args }) => {
    switch (op) {
      case 'library.begin':
        manifest = { ...args, owner: cfg.name };
        return;
      case 'library.put':
        if (interrupt) throw Error('Upload canceled');
        blocks.set(args.index, args.data);
        return;
      case 'library.finish':
        return manifest;
      case 'library.list':
        return [manifest];
      case 'library.get':
        return { data: blocks.get(args.index) };
      case 'library.delete':
        assert.equal(args.id, manifest.id);
        manifest = undefined;
        blocks.clear();
        return;
      default:
        assert.fail('Unexpected action ' + op);
    }
  });
  const file = await remote.publish('照片.webp', bytes);
  assert.equal(manifest.count, 2);
  assert.equal(JSON.parse(decrypt(cfg.library, file.id, manifest.data)).name, file.name);
  assert.deepEqual(decrypt(cfg.library, file.id + ':1', blocks.get(1)), bytes.subarray(CHUNK));
  const result = await remote.readShared(file.id);
  assert.deepEqual(Buffer.from(result.data), bytes);
  blocks.set(1, blocks.get(0));
  await assert.rejects(remote.readShared(file.id), { name: 'OperationError' });
  interrupt = true;
  await assert.rejects(remote.publish('again.webp', bytes), /Upload canceled/);
  assert.equal(manifest, undefined);
  assert.equal(blocks.size, 0);
});
