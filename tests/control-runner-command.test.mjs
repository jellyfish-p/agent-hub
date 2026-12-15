import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { id } from '../dist/packages/protocol/index.js';
import { Jobs } from '../dist/packages/storage/jobs.js';
import { contact, listen } from '../dist/packages/transport/ipc.js';

const runner = fileURLToPath(new URL('../dist/apps/runner/index.js', import.meta.url));

async function waitFor(test) {
  const deadline = Date.now() + 10000;
  while (!test()) {
    assert(Date.now() < deadline, 'runner did not reach expected state');
    await delay(25);
  }
}

async function command(t, program, options = {}, initial = {}) {
  const cwd = realpathSync(mkdtempSync(join(tmpdir(), 'hub-bound-runner-')));
  const jobs = new Jobs(cwd);
  const jid = id(),
    binding_id = id(),
    approval_id = id();
  let state = 'pending',
    cancelled = false;
  const server = await listen(async (msg) => {
    assert.equal(msg.id, jid);
    assert.equal(msg.binding_id, binding_id);
    if (msg.op === 'job.validate') return state === 'allow';
    if (msg.op === 'command.cancel') cancelled = true;
    else assert.equal(msg.op, 'command.poll');
    return { state, approval_id };
  });
  const status = {
    id: jid,
    binding_id,
    kind: 'terminal',
    state: 'queued',
    started: Date.now() / 1000,
    pid: null,
    ...initial,
  };
  jobs.create(status, {
    cwd,
    binding_id,
    worker_socket: server.path,
    wait_for_approval: true,
    argv: [process.execPath, '-e', program],
    ...options,
  });
  const proc = spawn(process.execPath, [runner, cwd, jid]);
  let errors = '';
  proc.stderr.on('data', (s) => (errors += s));
  const end = once(proc, 'close');
  t.after(async () => {
    if (proc.exitCode == null) proc.kill();
    const [code] = await end;
    server.close();
    jobs.close();
    rmSync(cwd, { recursive: true, force: true });
    assert.equal(code, 0, errors);
  });
  const statusOf = () => jobs.status(jid);
  const stop = async () => {
    jobs.requestStop(jid);
    await contact(jobs.socket(jid), { op: 'stop' });
  };
  return {
    cwd,
    statusOf,
    stop,
    end,
    approval_id,
    decide: (result) => (state = result),
    cancelled: () => cancelled,
    read: (tail) => jobs.read(jid, 0, tail),
  };
}

test('bound jobs spend no runtime while queued for approval and stop their process groups at the deadline', async (t) => {
  const program = `
    const child = require('node:child_process').spawn(process.execPath, ['-e',
      "process.on('SIGTERM',()=>{}); require('node:fs').writeFileSync('ready', String(process.pid)); setInterval(()=>{}, 1000)"
    ], {stdio:'ignore'});
    console.log('started');
  `;
  const job = await command(t, program, { run_limit_sec: 1 });
  await waitFor(() => job.statusOf().approval_id === job.approval_id);
  await delay(1100);
  assert.equal(job.statusOf().pid, null);
  assert.equal(job.read().output, '');
  job.decide('allow');
  const path = join(job.cwd, 'ready');
  await waitFor(() => existsSync(path));
  const pid = Number(readFileSync(path));
  assert.equal(job.statusOf().approval_id, undefined);
  await job.end;
  assert.equal(job.statusOf().state, 'stopped');
  assert.equal(job.statusOf().run_limit_exceeded, true);
  await waitFor(() => {
    try {
      process.kill(pid, 0);
      return false;
    } catch (e) {
      return e.code === 'ESRCH';
    }
  });
});

test('stopping a pending command cancels its approval, never spawning on late allow', async (t) => {
  const job = await command(t, "console.log('should not run')");
  await waitFor(() => job.statusOf().approval_id === job.approval_id);
  await job.stop();
  job.decide('allow');
  await job.end;
  assert.equal(job.cancelled(), true);
  assert.equal(job.statusOf().state, 'stopped');
  assert.equal(job.statusOf().pid, null);
});

test('a denied server review does not run the command or expose the command line', async (t) => {
  const job = await command(t, "console.log('hidden')");
  job.decide('reviewing');
  await waitFor(() => job.statusOf().reviewing);
  assert.equal(job.statusOf().approval_id, undefined);
  job.decide('deny');
  await job.end;
  assert.equal(job.statusOf().state, 'failed');
  assert.equal(job.statusOf().pid, null);
  assert.doesNotMatch(job.read().output, /hidden/);
});

test('unattended approved commands keep current logs through rotation', async (t) => {
  const job = await command(t, "console.log('x'.repeat(17 * 1024 ** 2)); console.log('完成')", {
    wait_for_approval: false,
  });
  await job.end;
  assert.equal(job.statusOf().state, 'done');
  assert.equal(job.read().truncated, true);
  assert.equal(job.read(1).output, '完成\n');
});

test('a bound runner persists the committed delta before publishing the final job state', async (t) => {
  const job = await command(
    t,
    `
    require('node:child_process').execFileSync('git',['init','-q']);
    console.log('ok');
  `,
    { wait_for_approval: false },
  );
  await job.end;
  const st = job.statusOf();
  assert.equal(st.state, 'done');
  const saved = JSON.parse(readFileSync(join(job.cwd, 'logs', st.id + '.head.json')));
  assert.equal(saved.workspace, job.cwd);
  assert.match(saved.delta.limitation, /HEAD unavailable/);
  assert.equal(saved.delta.after.error, undefined);
});

test('after asynchronous HEAD capture a stale binding prevents launch even without manual approvals', async (t) => {
  const job = await command(t, "console.log('not run')", {
    wait_for_approval: false,
    validate_binding: true,
  });
  job.decide('deny');
  await job.end;
  assert.equal(job.statusOf().state, 'failed');
  assert.equal(job.statusOf().pid, null);
  assert.match(job.statusOf().error, /no longer authorized/);
});

test('a fast grant clears the approval already shown on the queued job', async (t) => {
  for (const initial of [{ approval_id: id() }, { reviewing: true }]) {
    const job = await command(t, 'setInterval(()=>{},1000)', {}, initial);
    job.decide('allow');
    await waitFor(() => job.statusOf().pid);
    assert.equal(job.statusOf().approval_id, undefined);
    assert.equal(job.statusOf().reviewing, undefined);
    await job.stop();
    await job.end;
  }
});
