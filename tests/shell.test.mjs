import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { Workstation } from '../dist/apps/client/workstation.js';
import { active } from '../dist/packages/protocol/jobs.js';

const size = { cols: 80, rows: 24 };

function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), 'hub-shell-'));
  const project = join(root, 'project');
  mkdirSync(join(project, 'nested'), { recursive: true });
  const env = {
    HOME: root,
    PATH: '/bin:/usr/bin',
    SHELL: '/bin/sh',
    LANG: 'C',
    HISTFILE: '/dev/null',
    INPUTRC: '/dev/null',
    ENV: '/dev/null',
  };
  // Mutate the native environment. Replacing process.env as a JS object
  // can leave a detached runner inheriting the original login environment.
  const before = new Map(Object.keys(env).map((key) => [key, process.env[key]]));
  Object.assign(process.env, env);
  const connect = () => new Workstation('mac-a', project, join(root, 'state'), {});
  let host = connect();
  const call = (action, args = {}, owner = 'web', web = true) => host.route(owner, action, args, web);
  t.after(async () => {
    try {
      for (const { owner, id } of host.jobs.active()) {
        await call('shell.close', { id }, owner).catch(() => {});
      }
      for (let i = 0; i < 120 && host.jobs.active().length; i++) await sleep(50);
      assert.deepEqual(host.jobs.active(), []);
    } finally {
      host.jobs.close();
      for (const [key, value] of before) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
      rmSync(root, { recursive: true, force: true });
    }
  });

  async function open(workspace) {
    const job = await call('shell.open', { ...size, workspace });
    assert.equal(job.kind, 'terminal');
    assert.equal(job.interactive, true);
    const { id } = job;
    const write = (data) => call('shell.write', { id, data });
    let offset = 0;
    let version;
    let output = '';
    async function until(ready) {
      const deadline = Date.now() + 8000;
      while (Date.now() < deadline) {
        const page = await call('shell.read', { id, offset, version, wait_ms: 500 });
        offset = page.offset;
        version = page.status.version;
        output += page.output;
        if (ready(page.status, output)) return page.status;
        assert(active(page.status.state) || page.more, page.status.error || output);
      }
      assert.fail('Timed out waiting for shell output ' + JSON.stringify(output));
    }
    await until((s) => s.state === 'running' && s.pid);
    return { id, write, until };
  }

  function reconnect() {
    host.jobs.close();
    host = connect();
  }
  return { call, open, reconnect };
}

test('new shells use the chosen workspace and retain its history across reconnects', async (t) => {
  const { call, open, reconnect } = fixture(t);
  const { path } = await call('workspace.open', { path: 'nested' });
  const { id, write, until } = await open(path);
  await write('test "$HOME/project/nested" -ef . && printf "location-%s\\n" "correct"\r');
  await until((_, text) => text.includes('location-correct'));
  reconnect();
  assert.equal((await call('workspace.list')).workspaces[1].path, path);
  assert.deepEqual(
    (await call('shell.list', { workspace: path })).map((job) => job.id),
    [id],
  );
  assert.equal((await call('shell.list', { workspace: '.' })).length, 0);
  assert.equal((await call('shell.list', { workspace: path }, 'another')).length, 0);
  await write('exit\r');
  await until((s) => s.state === 'done');
});

test('a Web shell keeps its PTY, directory and variables across client reconnects', async (t) => {
  const { call, open, reconnect } = fixture(t);
  const { id, write, until } = await open();
  // Match expanded output, never the command echoed by the terminal.
  await write(
    'test "$HOME/project" -ef . && cd nested && test -t 0 && test -t 1 && name=kept && printf "ready-%s\\n" "$name"\r',
  );
  await until((_, text) => text.includes('ready-kept'));
  reconnect();
  assert.deepEqual(
    (await call('shell.list')).map((row) => row.id),
    [id],
  );
  await call('shell.resize', { id, cols: 94, rows: 38 });
  await write('stty size; printf "%s/%s\\n" "$name" "${PWD##*/}"\r');
  await until((_, text) => text.includes('38 94') && text.includes('kept/nested'));

  await write(
    'stty -echo; printf "prompt-%s\\n" "$name"; read reply; stty echo; printf "accepted=%s\\n" "${#reply}"\r',
  );
  await until((_, text) => text.includes('prompt-kept'));
  await Promise.all([until((_, text) => text.includes('accepted=12')), write('hidden-value\r')]);
  await write('exit 0\r');
  const ended = await until((s) => !active(s.state));
  assert.equal(ended.state, 'done');
  reconnect();
  const page = await call('shell.read', { id });
  assert.match(page.output, /ready-kept[\s\S]*accepted=12/);
  assert(!page.output.includes('hidden-value'));
  await assert.rejects(write('echo late\r'));
  await assert.rejects(call('shell.resize', { id, ...size }));
});

test('only the owning Web account can list, access and close a shell window', async (t) => {
  const { call, open } = fixture(t);
  await assert.rejects(call('shell.open', size, 'mac-b', false));
  await assert.rejects(call('shell.open', { cols: -1, rows: 24 }));
  const { id, write, until } = await open();
  await assert.rejects(call('shell.resize', { id, cols: 80, rows: 0 }));
  await assert.rejects(write('x'.repeat(16385)));
  await write('printf "window-%s\\n" one\r');
  await until((_, text) => text.includes('window-one'));
  assert.deepEqual(await call('shell.list', {}, 'other'), []);
  await assert.rejects(call('shell.list', {}, 'web', false));
  for (const action of ['shell.read', 'shell.write', 'shell.resize', 'shell.close']) {
    const args = { id, data: 'exit\r', ...size, owner: 'web' };
    await assert.rejects(call(action, args, 'other'));
    await assert.rejects(call(action, args, 'web', false));
  }
  for (const action of ['job.list', 'agent.list']) assert.deepEqual(await call(action), []);
  for (const action of ['job.read', 'job.stop', 'agent.get', 'agent.stop'])
    await assert.rejects(call(action, { id }));
  await call('shell.close', { id });
  const closed = await until((s) => !active(s.state));
  assert.equal(closed.state, 'stopped');
  const history = await call('shell.list');
  assert.deepEqual(
    history.map((s) => [s.id, s.state]),
    [[id, 'stopped']],
  );
  assert.match((await call('shell.read', { id })).output, /window-one/);
  await assert.rejects(call('shell.read', { id }, 'other'));
});

test('a shell retains fresh output and absolute offsets after rotating its transcript', async (t) => {
  const { call, open } = fixture(t);
  const { id, write } = await open();
  // 17 MiB crosses both 8 MiB boundaries, even with a partial PTY chunk.
  await write(
    "dd if=/dev/zero bs=65536 count=272 2>/dev/null | tr '\\000' x; printf '\\nlast-line\\n'; exit 0\r",
  );
  const deadline = Date.now() + 12000;
  while (active((await call('shell.list'))[0].state)) {
    assert(Date.now() < deadline, 'Timed out waiting for shell log rotation');
    await sleep(40);
  }
  const first = await call('shell.read', { id, offset: 0 });
  assert.equal(first.status.state, 'done');
  assert.equal(first.truncated, true);
  assert.equal(first.offset, first.status.log_start + Buffer.byteLength(first.output));
  const boundary = first.status.log_segment;
  const previous = await call('shell.read', { id, offset: boundary - 5 });
  assert.equal(previous.output, 'xxxxx');
  assert.equal(previous.offset, boundary);
  assert.equal(previous.more, true);
  let page = previous;
  let tail = '';
  while (page.more) {
    const { offset } = page;
    page = await call('shell.read', { id, offset });
    assert(page.offset > offset && !page.truncated);
    tail = (tail + page.output).slice(-100);
  }
  assert.match(tail, /last-line/);
});
