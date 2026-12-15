import assert from 'node:assert/strict';
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { History } from '../dist/apps/client/history.js';
import { id, pack } from '../dist/packages/protocol/index.js';
import { Jobs } from '../dist/packages/storage/jobs.js';

function fixture(t) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'hub-frames-')));
  const jobs = new Jobs(root);
  const history = new History(root, jobs, () => ({}));
  t.after(() => {
    jobs.close();
    rmSync(root, { recursive: true, force: true });
  });
  function add(fields = {}) {
    const job = {
      id: id(),
      agent: 'claude',
      kind: 'agent',
      state: 'done',
      started: 10.25,
      title: 'demo',
      version: id(),
      workspace: root,
      ...fields,
    };
    jobs.create(job, {});
    return job;
  }
  return { jobs, history, add };
}

async function fits(value) {
  const data = await pack(Buffer.alloc(32).toString('base64'), 'reply', { value });
  assert.ok(data.length <= 1e6, 'oversized encrypted response: ' + data.length);
  assert.ok(Buffer.byteLength(JSON.stringify({ op: 'reply', id: id(), data })) <= 1024 ** 2);
}

test('100 remote jobs with large goals, activity and change sets transmit only navigation metadata', async (t) => {
  const { jobs, history, add } = fixture(t);
  const goal = '密'.repeat(2048);
  const binding_id = id();
  for (let i = 0; i < 100; i++)
    add({
      remote_target: { binding_id, target: 'mac', goal },
      files: [{ name: 'private' }],
      changes: Array.from({ length: 80 }, () => ({ name: 'a'.repeat(256) })),
      activity: Array.from({ length: 8 }, () => ({ tool: 'remote_read', tool_use_id: 'a'.repeat(128) })),
    });
  for (const agents of [false, true]) {
    const list = jobs.list(agents);
    assert.equal(list.length, 100);
    await fits(list);
    for (const job of list) {
      assert.equal(job.remote_target.binding_id, binding_id);
      assert.equal(job.remote_target.goal, '');
      assert.equal(job.files, undefined);
      assert.equal(job.activity, undefined);
      assert.equal(job.changes, undefined);
    }
    assert.equal(jobs.status(list[0].id).remote_target.goal, goal);
  }
  const page = await history.list({ source: 'hub' });
  assert.equal(page.items.length, 32);
  assert.equal(page.items[0].job.remote_target.binding_id, binding_id);
  assert.equal(page.items[0].job.changes, undefined);
  await fits(page);
  add({ started: 12 });
  const second = await history.list({ source: 'hub', cursor: page.cursor });
  assert.equal(second.items.length, 32);
  assert.equal(new Set([...page.items, ...second.items].map((item) => item.id)).size, 64);
  assert.equal((await history.list({ source: 'hub', cursor: '1' })).items[0].id, page.items[0].id);
});

test('byte-limited job and activity cursors resume at the last item actually sent', async (t) => {
  const { jobs, add } = fixture(t);
  const ids = Array.from({ length: 100 }, () => add({ workspace: '\x01'.repeat(2000) }).id);
  const received = [];
  let cursor;
  do {
    const page = jobs.listPage(false, 100, undefined, undefined, cursor);
    await fits(page);
    assert.ok(page.items.length < 100);
    received.push(...page.items.map((job) => job.id));
    cursor = page.cursor;
  } while (cursor);
  assert.deepEqual(received, ids.sort().reverse());
  const job = ids[0];
  for (let i = 0; i < 100; i++) jobs.recordActivity(job, { tool: '\x01'.repeat(2000), at: i });
  const first = jobs.activity(job);
  assert.ok(first.items.length < 100 && first.more);
  const last = jobs.activity(job, first.cursor);
  await fits(first);
  await fits(last);
  assert.deepEqual(
    [...first.items, ...last.items].map((e) => e.at),
    Array.from({ length: 100 }, (_, i) => i),
  );
});

test('escaped logs and final answers share a frame budget without dropping or replaying UTF-8', async (t) => {
  const { jobs, add } = fixture(t);
  const job = add({ remote_target: { binding_id: id(), target: 'mac', goal: '目'.repeat(2048) } });
  const result = '\x1b'.repeat(60000);
  const text = '\x1b'.repeat(96000) + '中🧪\x1b'.repeat(21000);
  jobs.save(job, undefined, result);
  writeFileSync(jobs.log(job.id), text);
  let offset = 0,
    output = '';
  for (;;) {
    const page = jobs.read(job.id, offset);
    await fits(page);
    assert.equal(page.result, result);
    assert.equal(page.status.remote_target.goal, job.remote_target.goal);
    assert.ok(page.offset > offset);
    output += page.output;
    offset = page.offset;
    assert.equal(offset, Buffer.byteLength(output));
    if (!page.more) break;
  }
  assert.equal(output, text);
  writeFileSync(jobs.log(job.id), 'a'.repeat(96000));
  const plain = jobs.read(job.id);
  assert.equal(plain.output.length, 96000);
  assert.equal(plain.more, false);
});
