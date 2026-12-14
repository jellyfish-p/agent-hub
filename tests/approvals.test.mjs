import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { Workstation } from '../dist/apps/client/workstation.js';
import { Approvals } from '../dist/apps/runner/approvals.js';
import { active, initialPermission } from '../dist/packages/protocol/jobs.js';

test('new tasks never opt into elevated modes due to catalog order', () => {
  assert.equal(initialPermission(['full', 'auto', 'ask']), 'ask');
  assert.equal(initialPermission(['auto', 'read-only', 'full']), 'read-only');
  assert.equal(initialPermission(['auto', 'acceptEdits', 'dontAsk', 'bypassPermissions']), 'dontAsk');
  assert.equal(initialPermission(['full', 'yolo', 'auto']), undefined);
});

test('approval queue rejects stale replies, cancellations, timeouts and shutdown', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const changes = [];
  const approvals = new Approvals((id) => changes.push(id));
  const request = { title: '允许本次操作？', detail: 'npm test' };
  const first = approvals.request(request);
  const cancel = new AbortController();
  const second = approvals.request(request, cancel.signal);
  const third = approvals.request(request);
  assert.equal(changes.length, 1);
  const id = changes[0];
  assert.deepEqual(approvals.handle(id), request);
  approvals.handle(id, true);
  assert.equal(await first, true);
  assert.throws(() => approvals.handle(id, true), /已结束/);
  cancel.abort();
  assert.equal(await second, false);
  assert.equal(changes.length, 3);
  assert.equal(new Set(changes).size, 3);
  t.mock.timers.tick(599999);
  assert.deepEqual(approvals.handle(changes[2]), request);
  t.mock.timers.tick(1);
  assert.equal(await third, false);
  assert.equal(changes.at(-1), undefined);
  const last = approvals.request(request);
  approvals.close();
  assert.equal(await last, false);
  assert.equal(await approvals.request(request), false);
});

test('only the originating Web account can review a pending operation and decide once', async (t) => {
  const cwd = mkdtempSync(join(tmpdir(), 'hub-approval-'));
  const executable = join(cwd, 'codex');
  writeFileSync(executable, readFileSync(new URL('./fixtures/codex.cjs', import.meta.url)), {
    mode: 0o700,
  });
  const entry = {
    executable,
    models: ['fixture-model'],
    efforts: ['high'],
    streaming: true,
    supports_steer: true,
    permission_modes: ['ask', 'auto', 'read-only', 'full'],
  };
  const host = new Workstation('mac-a', cwd, join(cwd, 'state'), {
    codex: entry,
    agy: { ...entry, permission_modes: ['ask', 'deny'], supports_full_access: true },
  });
  const call = (action, args, owner = 'web', web = true) => host.route(owner, action, args, web);
  t.after(async () => {
    try {
      for (const { id } of host.jobs.active()) await call('agent.stop', { id }).catch(() => {});
      for (let i = 0; i < 120 && host.jobs.active().length; i++) await sleep(50);
      assert.deepEqual(host.jobs.active(), []);
    } finally {
      host.jobs.close();
      rmSync(cwd, { recursive: true, force: true });
    }
  });
  const start = (options = {}) =>
    call('agent.start', {
      agent: 'codex',
      model: 'fixture-model',
      effort: 'high',
      prompt: '测试权限请求',
      ...options,
    });
  async function waitFor(id, condition) {
    for (let i = 0; i < 200; i++) {
      const job = host.jobs.status(id);
      if (condition(job)) return job;
      assert(active(job.state), job.error || job.state);
      await sleep(30);
    }
    assert.fail('Runner timed out');
  }
  await assert.rejects(start({ agent: 'agy', permission: 'full', full_access: true }), /不支持/);
  await assert.rejects(start({ permission: 'yolo' }), /不支持/);
  entry.permission_modes = ['full'];
  await assert.rejects(start(), /请先选择权限/);
  entry.permission_modes = ['ask', 'full'];
  const { id, permission } = await start();
  assert.equal(permission, 'ask');
  const { approval_id } = await waitFor(id, (job) => !!job.approval_id);
  const request = { id, approval_id };
  assert.match((await call('agent.approval', request)).detail, /npm test/);
  for (const action of ['agent.list', 'agent.get'])
    assert.doesNotMatch(JSON.stringify(await call(action, { id }, 'desk')), /npm test|运行项目测试/);
  for (const action of ['agent.approval', 'agent.approve']) {
    const args = { ...request, allow: true };
    await assert.rejects(call(action, args, 'desk'), /发起任务/);
    await assert.rejects(call(action, args, 'web', false), /发起任务/);
    await assert.rejects(call(action, { ...args, approval_id: id }), /已结束/);
  }
  await assert.rejects(call('agent.approve', { ...request, allow: 'true' }), /Invalid approval/);
  const decision = { ...request, allow: true };
  assert.deepEqual(await call('agent.approve', decision), { accepted: true });
  await assert.rejects(call('agent.approve', decision), /已结束/);
  const done = await waitFor(id, (job) => job.state === 'done');
  assert.equal(done.approval_id, undefined);
  assert.match(host.jobs.result(id), /已批准本次操作/);

  const next = await start({ parent: id });
  const pending = await waitFor(next.id, (job) => !!job.approval_id);
  await call('agent.stop', { id: next.id });
  const stopped = await waitFor(next.id, (job) => job.state === 'stopped');
  assert.equal(stopped.approval_id, undefined);
  await assert.rejects(call('agent.approve', { ...pending, allow: true }), /已结束/);
});
