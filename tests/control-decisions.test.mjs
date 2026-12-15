import test from 'node:test';
import assert from 'node:assert/strict';
import { setImmediate as tick } from 'node:timers/promises';
import { Decisions } from '../dist/apps/client/decisions.js';
import { id } from '../dist/packages/protocol/index.js';
import { sha } from '../dist/packages/storage/common.js';
function fixture() {
  const binding = {
    binding_id: id(),
    workspace: '/Users/developer/Documents/multi-device-agent-lab',
    control_mode: 'workspace',
    goal: 'run test',
    reviewer: 'server',
    fingerprint: sha('m'),
    expires_at: Date.now() / 1000 + 600,
  };
  const calls = [],
    results = [];
  let valid = true;
  const store = {
    get() {
      if (!valid) throw Error('revoked');
      return binding;
    },
    operations: { save: (op, v) => results.push(v) },
    reviews: {
      cancel() {},
      submit: async (...args) => {
        calls.push(args);
        return 'allow';
      },
    },
  };
  const job = {
    id: id(),
    state: 'running',
    agent: 'codex',
    permission: 'ask',
    turn_id: 'turn',
    binding_id: binding.binding_id,
  };
  const queue = new Decisions(store, { status: () => job, stopRequested: () => false });
  const write = (content) =>
    queue.open(
      binding,
      'remote.write',
      { path: 'readme', content },
      { operation: { actor: 'tz', action: 'remote.write', operation_id: id() } },
      () => ({ sha256: sha(content) }),
    );
  return {
    job,
    queue,
    binding,
    calls,
    results,
    store,
    write,
    revoke: () => {
      valid = false;
    },
  };
}
test('only disclosable material goes to server and revoked in-flight decisions cannot execute', async () => {
  const { write, calls, results, revoke, store, queue } = fixture();
  write('ok');
  write('TOKEN=private');
  write('中'.repeat(7000));
  await tick();
  assert.equal(calls.length, 1);
  assert.equal(results[0].sha256, sha('ok'));
  let finish;
  store.reviews.submit = () =>
    new Promise((r) => {
      finish = r;
    });
  write('test');
  await tick();
  revoke();
  finish('allow');
  await tick();
  queue.sweep();
  assert.equal(results.filter((r) => r.status === 'interrupted').length, 3);
});
test('a server handoff becomes visible across Web sessions until revoked', async () => {
  const { queue, store, write, revoke } = fixture();
  store.reviews.submit = async () => 'needs_user';
  const { approval_id } = write('update');
  assert.deepEqual(queue.fileApprovals(), []);
  await tick();
  assert.deepEqual(
    queue.fileApprovals().map((item) => item.id),
    [approval_id],
  );
  revoke();
  assert.deepEqual(queue.fileApprovals(), []);
});
test('manual material is byte-exact across pages and decisions can be claimed only once', () => {
  const { binding, write, queue, results } = fixture();
  binding.reviewer = 'user';
  const content = '🌱'.repeat(64000);
  const { approval_id: id } = write(content);
  let cursor,
    raw = '',
    digest;
  do {
    const page = queue.web('approval.get', { id, cursor });
    assert(page.text.isWellFormed());
    cursor = page.next_cursor;
    raw += page.text;
    digest = page.action_digest;
  } while (cursor);
  assert.equal(sha(raw), digest);
  assert.equal(JSON.parse(raw).parameters.content, content);
  const approve = (action_digest) => queue.web('approval.decide', { id, action_digest, allow: true });
  assert.throws(() => approve(''));
  approve(digest);
  assert.throws(() => approve(digest));
  assert.equal(results.length, 1);
});
test('whole-turn Codex approvals remain manual and cannot transfer to a newer turn', async () => {
  const { queue, job, calls, binding } = fixture();
  binding.allow_native_dev = true;
  const data = { ...job, manual: true, request_id: 'r', detail: { permissions: { network: true } } };
  const { approval_id } = queue.runner({ ...data, op: 'native.open' });
  await tick();
  assert.equal(calls.length, 0);
  const { action_digest } = queue.web('approval.get', { id: approval_id });
  queue.web('approval.decide', { id: approval_id, action_digest, allow: true });
  job.turn_id = 'next';
  assert.equal(queue.runner({ ...data, approval_id, op: 'native.poll' }).state, 'deny');
});
