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
