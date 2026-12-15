import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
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
