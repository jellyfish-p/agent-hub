import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import test from 'node:test';
import { Operations } from '../dist/packages/storage/operations.js';
import { id } from '../dist/packages/protocol/index.js';
import { Remote, UnknownOperation } from '../dist/packages/protocol/remote.js';

test('lost acknowledgements query the original receiver without replaying mutations', async (t) => {
  const state = mkdtempSync(join(tmpdir(), 'hub-receipts-'));
  const db = new Operations(state, 'relay');
  t.after(() => {
    db.close();
    rmSync(state, { recursive: true, force: true });
  });
  const remote = new Remote({}, () => {});
  let actions = 0;
  remote.peer = async (to, action, args) => {
    assert.equal(to, 'mac');
    if (action === 'control.operation.get') return db.get({ actor: 'web', ...args });
    await db.run('web', action, args, async () => ({ count: ++actions }));
    throw Error('dropped');
  };
  for (const action of ['control.open', 'control.start', 'remote.exec', 'remote.write']) {
    const operation_id = id();
    const result = await remote.mutate('mac', action, { path: 'a', operation_id });
    assert.equal(result.operation_id, operation_id);
    assert.deepEqual(await remote.mutate('mac', action, { operation_id, path: 'a' }), result);
    await assert.rejects(
      db.run('web', action, { operation_id, path: 'b' }, async () => ({})),
      /conflict/,
    );
  }
  assert.equal(actions, 4);
  remote.peer = async () => {
    throw Error('offline');
  };
  await assert.rejects(remote.mutate('mac', 'control.start'), UnknownOperation);
  const op = { actor: 'tz', action: 'remote.edit', operation_id: id() };
  await db.run('tz', op.action, op, async () => ({ status: 'pending' }));
  db.recover();
  assert.equal(db.get(op).status, 'interrupted');
  assert.throws(() => db.get({ ...op, actor: 'other' }));
});

test('a matching revoke may finish after recovery without replaying other mutations', async (t) => {
  const state = mkdtempSync(join(tmpdir(), 'hub-revoke-'));
  const db = new Operations(state, 'relay');
  t.after(() => {
    db.close();
    rmSync(state, { recursive: true, force: true });
  });
  const args = { binding_id: id(), operation_id: id() };
  let attempts = 0;
  const retry = (action, request = args) =>
    db.run('web', action, request, async () => ({ revoked: true, attempt: ++attempts }));
  for (const action of ['control.revoke', 'control.start', 'remote.write', 'approval.decide'])
    await db.run('web', action, args, async () => ({ status: 'processing' }));
  db.recover();
  await assert.rejects(retry('control.revoke', { ...args, binding_id: id() }), /conflict/);
  for (const action of ['control.start', 'remote.write', 'approval.decide'])
    assert.equal((await retry(action)).status, 'interrupted');
  const revoked = await retry('control.revoke');
  assert.equal(revoked.revoked, true);
  assert.deepEqual(await retry('control.revoke'), revoked);
  assert.equal(attempts, 1);
});

test('bound Codex mutations use an envelope unavailable to targets before opt-in support', async () => {
  const remote = new Remote({}, () => {});
  const calls = [];
  remote.peer = async (to, action, args) => {
    calls.push([to, action, args.method]);
    return { operation_id: args.operation_id };
  };
  await remote.mutate('tz', 'agent.steer', { id: id() });
  await remote.mutate('mac', 'agent.start', { prompt: 'test', binding_id: id() });
  await remote.mutate('mac', 'agent.steer', { id: id(), binding_id: id() });
  await remote.mutate('mac', 'agent.stop', { id: id(), binding_id: id() });
  assert.deepEqual(calls, [
    ['tz', 'control.steer', undefined],
    ['mac', 'control.codex', 'agent.start'],
    ['mac', 'control.codex', 'agent.steer'],
    ['mac', 'control.call', 'agent.stop'],
  ]);
});
