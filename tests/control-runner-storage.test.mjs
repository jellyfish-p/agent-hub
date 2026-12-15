import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { id } from '../dist/packages/protocol/index.js';
import { Jobs } from '../dist/packages/storage/jobs.js';

function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), 'hub-bound-storage-'));
  const jobs = new Jobs(root);
  t.after(() => {
    jobs.close();
    rmSync(root, { recursive: true, force: true });
  });
  function add(fields) {
    const job = { id: id(), started: 1, kind: 'agent', state: 'done', workspace: '/project', ...fields };
    jobs.create(job, {});
    return job;
  }
  return { jobs, add };
}

test('binding lists filter before paging and retain a stable cursor across same-time jobs', (t) => {
  const { jobs, add } = fixture(t);
  const binding = id();
  const session_root = id();
  const remote_target = { binding_id: binding };
  add({ session_root, remote_target });
  const current = add({ session_root, remote_target, started: 2 });
  add({ session_root, started: 3 });
  assert.equal(jobs.bound(session_root).id, current.id);
  assert.equal(jobs.bound(id()), null);
  const rows = Array.from({ length: 10 }, () => add({ binding_id: binding }).id);
  add({ binding_id: binding, workspace: '/other' });
  add({ binding_id: id() });
  add({ binding_id: binding, kind: 'terminal' });
  const list = (cursor) => jobs.list(true, 5, '/project', binding, cursor);
  const first = list();
  add({ binding_id: binding, started: 4 });
  const second = list(first.at(-1));
  assert.deepEqual(
    [...first, ...second].map((x) => x.id),
    rows.sort().reverse(),
  );
  assert.deepEqual(list(second.at(-1)), []);
  assert.throws(() => list({ started: null }), /cursor/);
});

test('tail_lines scans rotated logs, respects the final newline and preserves absolute UTF-8 offsets', (t) => {
  const { jobs, add } = fixture(t);
  const first = '太早\n第二行\n🌱';
  const boundary = 41 + Buffer.byteLength(first);
  const { id } = add({ kind: 'terminal', log_start: 41, log_segment: boundary });
  writeFileSync(jobs.log(id, 41), first);
  for (const suffix of ['', '\n']) {
    const last = '最后一行' + suffix;
    writeFileSync(jobs.log(id, boundary), '花园\n' + last);
    const tail = jobs.read(id, 0, 1);
    assert.equal(tail.output, last);
    assert.equal(tail.offset, boundary + Buffer.byteLength('花园\n' + last));
    const page = jobs.read(id, 0, 2);
    assert.equal(page.output, '🌱');
    assert.equal(page.offset, boundary);
    assert.equal(page.more, true);
    assert.equal(jobs.read(id, page.offset).output, '花园\n' + last);
    assert(jobs.read(id, 0, 4).truncated);
  }
  assert.throws(() => jobs.read(id, 0, 0), /tail_lines/);
  assert.throws(() => jobs.read(id, 0, 1.5), /tail_lines/);
});
