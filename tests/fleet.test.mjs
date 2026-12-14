import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { Workstation } from '../dist/apps/client/workstation.js';
import { API, CHUNK, id, pack, unpack } from '../dist/packages/protocol/index.js';
import { Remote } from '../dist/packages/protocol/remote.js';
import { now } from '../dist/packages/storage/jobs.js';

function workstation(t, name) {
  const root = mkdtempSync(join(tmpdir(), 'hub-fleet-'));
  const host = new Workstation(name, root, join(root, 'state'), {});
  t.after(() => {
    host.jobs.close();
    rmSync(root, { recursive: true, force: true });
  });
  return host;
}

test('fleet summaries expose active jobs and approval indicators without private run or shell state', async (t) => {
  const host = workstation(t, 'desk');
  function create(fields) {
    const job = {
      id: id(),
      version: id(),
      owner: 'web',
      device: host.name,
      title: '检查项目',
      kind: 'agent',
      state: 'running',
      started: now(),
      pid: 321,
      ...fields,
    };
    host.jobs.create(job, { prompt: 'private' });
    return job;
  }
  const agent = create({
    agent: 'codex',
    model: 'fixture',
    effort: 'high',
    permission: 'ask',
    approval_id: id(),
    session: 'private',
    last_steer: 'private',
    files: [{ path: '/private/document' }],
  });
  const command = create({ kind: 'terminal', title: 'verify', state: 'queued', owner: 'desktop' });
  create({ kind: 'terminal', interactive: true });
  create({ state: 'done' });
  create({ started: 0 }); // stale runner
  for (const [actor, web] of [
    ['web', true],
    ['desktop', false],
  ]) {
    const { project, jobs } = await host.route(actor, 'fleet.status', {}, web);
    assert.equal(project, host.project);
    assert.deepEqual(jobs.map((job) => job.id).sort(), [agent.id, command.id].sort());
    const pending = jobs.find((job) => job.approval_id);
    assert.equal(pending.owner, agent.owner);
    assert.equal(pending.approval_id, agent.approval_id);
    assert.equal(pending.pid, null);
    assert.doesNotMatch(JSON.stringify(jobs), /private/);
  }
  await assert.rejects(
    host.route('web', 'terminal.start', { command: 'unregistered' }, true),
    /registered/,
  );
});

test('deep links resolve by ID outside the history page and preserve shell ownership', async (t) => {
  const host = workstation(t, 'desk');
  const read = (id, tab, actor = 'web') => host.route(actor, 'workspace.item', { id, tab }, true);
  const create = (started, fields = {}) => {
    const job = {
      device: host.name,
      owner: 'web',
      id: id(),
      version: id(),
      pid: null,
      title: 'test',
      kind: 'agent',
      state: 'done',
      started,
      ...fields,
    };
    host.jobs.create(job, { prompt: 'private' });
    return job.id;
  };
  const job = create(1);
  const shell = create(2, { kind: 'terminal', interactive: true });
  for (let i = 0; i < 101; i++) create(3 + i);
  assert(!host.jobs.list(false).some((row) => row.id === job));
  assert.equal((await read(job, 'agent')).id, job);
  assert.equal((await read(shell, 'terminal')).id, shell);
  assert.equal(await read(shell, 'agent'), null);
  assert.equal(await read(job, 'terminal'), null);
  assert.equal(await read(shell, 'terminal', 'other'), null);
  assert.equal(await read(id(), 'agent'), null);
  await assert.rejects(host.route('web', 'workspace.item', { id: job, tab: 'agent' }), /Web login/);
});

test('Web forwards temp receipts in verified chunks between two independent device keys', async (t) => {
  const hosts = { desk: workstation(t, 'desk'), laptop: workstation(t, 'laptop') };
  const peers = Object.fromEntries(
    Object.keys(hosts).map((name) => [name, randomBytes(32).toString('base64')]),
  );
  let corrupt = false;
  const remote = new Remote({ name: 'web', peers, library: '' }, async (op, { to, data }, rid) => {
    assert.equal(op, 'peer');
    const label = [API, 'web', to, rid].join('|');
    const { action, args } = await unpack(peers[to], label, data);
    const value = await hosts[to].route('web', action, args, true);
    if (action === 'file.temp') {
      assert.equal(value.path, undefined);
      if (corrupt && args.offset === CHUNK) value.data = Buffer.alloc(7).toString('base64');
    }
    return pack(peers[to], label + '|reply', { value });
  });
  const bytes = randomBytes(CHUNK + 7);
  const source = await remote.send('desk', '交接.bin', bytes);
  const fetch = () => remote.fetchTemp('desk', source.id);
  const { name, data } = await fetch();
  const target = await remote.send('laptop', name, data);
  assert.equal(target.sha256, source.sha256);
  assert.equal(target.name, source.name);
  assert.notEqual(target.path, source.path);
  assert.deepEqual(readFileSync(target.path), bytes);
  corrupt = true;
  await assert.rejects(fetch(), /SHA-256 mismatch/);
  const host = hosts.desk;
  await assert.rejects(host.route('mcp', 'file.temp', { id: source.id, web: true }), /Web login/);
  await assert.rejects(remote.fetchTemp('desk', '../secret'), /Invalid ID/);
  await assert.rejects(remote.peer('desk', 'file.temp', { id: source.id, offset: 1 }), /Invalid offset/);
  writeFileSync(source.path, Buffer.alloc(bytes.length));
  await assert.rejects(fetch(), /SHA-256 mismatch/);
  unlinkSync(source.path);
  symlinkSync(target.path, source.path);
  await assert.rejects(host.route('web', 'file.temp', { id: source.id, offset: 0 }, true));
});
