import assert from 'node:assert/strict';
import { mkdtempSync, realpathSync, rmSync, writeFileSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import test from 'node:test';
import { Workstation } from '../dist/apps/client/workstation.js';
import { id } from '../dist/packages/protocol/index.js';
async function target(t) {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'hub-control-')));
  const config = join(dir, 'control.json');
  writeFileSync(config, JSON.stringify({ remote_control: true, allow_yolo: true }));
  const executable = join(dir, 'codex');
  writeFileSync(executable, readFileSync('tests/fixtures/codex.cjs'), { mode: 0o700 });
  const host = new Workstation('mac', dir, join(dir, 'state'), {
    codex: {
      executable,
      models: ['fixture-model'],
      efforts: ['high'],
      streaming: true,
      supports_steer: true,
      permission_modes: ['read-only', 'ask', 'full'],
    },
  });
  const control = await host.enableControl(
    { name: 'mac', url: 'wss://relay/ws', password: 'mac', peers: { tz: 'tz', other: 'other' } },
    config,
  );
  control.online();
  t.after(async () => {
    for (const j of host.jobs.active())
      await host.route('phone', 'job.stop', { id: j.id }, true).catch(() => {});
    for (let i = 0; host.jobs.active().length && i < 100; i++) await delay(50);
    control.close();
    host.jobs.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const web = (action, args = {}, actor = 'web') =>
    host.route(actor, action, { operation_id: id(), ...args }, true);
  const open = (control_mode = 'workspace', reviewer = 'user') =>
    web('control.open', {
      workspace: dir,
      orchestrator: 'tz',
      control_mode,
      reviewer,
      goal: 'run test',
      confirmed: true,
    });
  async function done(jid) {
    for (let i = 0; i < 250; i++) {
      const page = host.jobs.read(jid);
      if (!['running', 'queued', 'stopping'].includes(page.status.state)) return page;
      await delay(30);
    }
    assert.fail('timeout');
  }
  return { dir, web, host, control, open, done };
}
test('target authenticates target binding and holds a read-only Codex review through YOLO resumes', async (t) => {
  const { web, open, host, done } = await target(t);
  const { binding_id } = await open('yolo', 'none');
  assert.equal((await host.route('tz', 'catalog', { binding_id })).binding.binding_id, binding_id);
  await assert.rejects(host.route('other', 'catalog', { binding_id }), /Wrong/);
  await assert.rejects(host.route('tz', 'control.open', { binding_id }), /Web/);
  const parent_job = id();
  const first = await host.route('tz', 'control.call', {
    method: 'agent.start',
    prompt: '当前权限',
    operation_id: id(),
    binding_id,
    parent_job,
    review: true,
  });
  assert.deepEqual(first.parent_orchestrator, { device: 'tz', job_id: parent_job });
  assert.equal((await done(first.id)).result, 'read-only');
  const next = await web('agent.start', { binding_id, parent: first.id, prompt: '当前权限' }, 'phone');
  assert.equal((await done(next.id)).result, 'read-only');
  await assert.rejects(web('agent.start', { parent: first.id, prompt: 'change' }), /context/);
  await assert.rejects(host.route('tz', 'job.read', { id: first.id }), /context/);
  await web('control.revoke', { binding_id }, 'phone');
  await assert.rejects(web('agent.start', { binding_id, parent: first.id, prompt: 'try' }), /Binding/);
  assert.equal((await web('job.read', { binding_id, id: first.id }, 'phone')).result, 'read-only');
});

test('frozen writes allow cross-account consent once, recheck conflicts and never fall back after revoke', async (t) => {
  const { dir, open, web, host } = await target(t);
  const { binding_id } = await open();
  const path = join(dir, 'note');
  const args = { binding_id, path, content: 'new', operation_id: id() };
  const run = () => host.route('tz', 'remote.write', args);
  const pending = await run();
  assert.equal(pending.status, 'pending');
  assert.deepEqual(await run(), pending);
  const [item] = await web('approval.list', { binding_id }, 'phone');
  assert.equal(item.id, pending.approval_id);
  assert.deepEqual((await web('fleet.status', {}, 'phone')).file_approvals, [
    {
      id: item.id,
      binding_id,
      action: 'remote.write',
      action_digest: item.action_digest,
      expires_at: item.expires_at,
    },
  ]);
  assert.equal((await host.route('tz', 'fleet.status', {})).file_approvals, undefined);
  const { action_digest } = await web('approval.get', { id: item.id }, 'phone');
  const decide = { id: item.id, action_digest, allow: true };
  await assert.rejects(host.route('tz', 'approval.decide', decide), /Web/);
  const result = await Promise.allSettled([
    web('approval.decide', decide, 'phone'),
    web('approval.decide', decide),
  ]);
  assert.equal(result.filter((r) => r.status === 'fulfilled').length, 1);
  assert.deepEqual((await web('fleet.status', {}, 'phone')).file_approvals, []);
  assert.equal(readFileSync(path, 'utf8'), 'new');
  const { sha256 } = await host.route('tz', 'remote.read', { binding_id, path });
  assert.equal((await run()).sha256, sha256);
  const edit = () =>
    host.route('tz', 'remote.edit', {
      binding_id,
      path,
      expected_sha256: sha256,
      edits: [{ old_text: 'new', new_text: 'updated' }],
      operation_id: id(),
    });
  await edit();
  const [second] = await web('approval.list', { binding_id });
  writeFileSync(path, 'changed');
  await assert.rejects(web('approval.decide', { ...second, allow: true }), /conflict/);
  assert.equal(readFileSync(path, 'utf8'), 'changed');
  await web('control.revoke', { binding_id });
  await assert.rejects(run(), /Binding/);
  await assert.rejects(
    host.route('tz', 'remote.write', { ...args, binding_id: undefined }),
    /Unsupported/,
  );
  const yolo = await open('yolo', 'none');
  const response = await host.route('tz', 'remote.write', {
    ...args,
    path: 'ok',
    binding_id: yolo.binding_id,
    operation_id: id(),
  });
  assert.equal(response.status, 'done');
  assert.deepEqual(await web('approval.list', yolo), []);
});

test('a command is gated, deduplicated, can be stopped before execution and keeps its job receipt', async (t) => {
  const { host, web, open, done, dir } = await target(t);
  const exec = (binding, operation_id = id()) =>
    host.route('tz', 'remote.exec', {
      binding_id: binding.binding_id,
      operation_id,
      command: 'printf ok >> marker; echo 完成',
    });
  await assert.rejects(exec(await open()), /isolation/);
  const full = await open('full');
  const pending = await exec(full);
  assert(pending.approval_id);
  await web('job.stop', { id: pending.job_id }, 'phone');
  assert.equal((await done(pending.job_id)).status.state, 'stopped');
  assert.deepEqual(await web('approval.list', full), []);
  const ready = await exec(full);
  const [approval] = await web('approval.list', full);
  assert.equal(approval.job_id, ready.job_id);
  await web(
    'approval.decide',
    { id: approval.id, action_digest: approval.action_digest, allow: true },
    'phone',
  );
  const page = await done(ready.job_id);
  assert.equal(page.output, '完成\n');
  assert.deepEqual(await exec(full, ready.operation_id), ready);
  assert.equal(readFileSync(join(dir, 'marker'), 'utf8'), 'ok');
  const yolo = await open('yolo', 'none');
  const other = await exec(yolo);
  assert.equal((await done(other.job_id)).status.state, 'done');
  assert.equal(readFileSync(join(dir, 'marker'), 'utf8'), 'okok');
  assert.deepEqual(await web('approval.list', yolo), []);
});

test('a standalone review receipt cannot be queried through a bound MCP context', async (t) => {
  const { open, host, done } = await target(t);
  const operation_id = id();
  const job = await host.route('tz', 'agent.review', {
    agent: 'codex',
    model: 'fixture-model',
    effort: 'high',
    prompt: '当前权限',
    operation_id,
  });
  await done(job.id);
  const args = { action: 'agent.review', operation_id };
  assert.equal((await host.route('tz', 'control.operation.get', args)).id, job.id);
  const { binding_id } = await open();
  await assert.rejects(
    host.route('tz', 'control.call', { ...args, binding_id, method: 'control.operation.get' }),
  );
});
