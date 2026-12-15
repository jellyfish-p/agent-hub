import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { id } from '../dist/packages/protocol/index.js';
import { runAgent } from '../dist/packages/agents/index.js';

function setup(t, transform = (source) => source) {
  const cwd = realpathSync(mkdtempSync(join(tmpdir(), 'hub-bound-codex-')));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const executable = join(cwd, 'codex');
  writeFileSync(
    executable,
    transform(readFileSync(new URL('./fixtures/codex.cjs', import.meta.url), 'utf8')),
    { mode: 0o700 },
  );
  const spec = {
    cwd,
    executable,
    binding_id: id(),
    agent: 'codex',
    model: 'fixture-model',
    effort: 'high',
    prompt: '当前权限',
    session: null,
    permission: 'read-only',
    images: [],
    supports_steer: true,
  };
  const output = [];
  const run = (options = {}, extra = {}) =>
    runAgent(
      { ...spec, ...options },
      {
        signal: AbortSignal.timeout(5000),
        onSteer() {},
        started() {},
        emit(s) {
          output.push(s);
        },
        publish(s) {
          output.push(s);
        },
        ...extra,
      },
    );
  return { spec, run, output };
}

test('bound Codex requires explicit verified sandbox on both initial and resumed threads', async (t) => {
  const { run } = setup(t);
  const { session } = await run();
  for (const permission of ['ask', 'full', 'read-only'])
    assert.equal((await run({ session, permission })).answer, permission);
  for (const options of [
    { permission: undefined },
    { permission: 'auto' },
    { supports_steer: false },
    { images: ['/file'] },
  ])
    await assert.rejects(run(options), /bound Codex|app-server/);
  for (const [field, value] of [
    ['cwd: process.cwd(),', "cwd: '/unexpected',"],
    ['cwd: process.cwd(),', ''],
    ['id: threadId, cwd: process.cwd(),', 'id: threadId,'],
    ['runtimeWorkspaceRoots: [process.cwd()]', "runtimeWorkspaceRoots:['/other']"],
    ['networkAccess: false', 'networkAccess:true'],
    ['excludeSlashTmp:', 'ignored:'],
    ['excludeTmpdirEnvVar:', 'ignored:'],
    ['writableRoots: []', "writableRoots:['/outside']"],
  ]) {
    const { run } = setup(t, (s) => s.replace(field, value));
    await assert.rejects(run({ permission: 'ask', session }), /workspace or sandbox/);
  }
});

test('native review freezes complete operations and routes turn-wide grants only to manual approval', async (t) => {
  const { run, output } = setup(t);
  const cases = [
    ['测试权限请求', /npm test/, false],
    ['测试文件权限', /PRIVATE_DIFF/, false],
    ['测试网络权限', /example.org/, false],
    ['测试本轮权限', /network/, true],
    ['测试超长权限', /x{16385}/, false],
  ];
  for (const [prompt, expected, manual] of cases) {
    const requests = [];
    const result = await run(
      { prompt, permission: 'ask' },
      {
        approve: () => assert.fail('legacy queue requested'),
        approveNative: async (request) => {
          requests.push(request);
          return true;
        },
      },
    );
    assert.equal(requests.length, 1);
    const request = requests[0];
    assert(request.turn_id);
    assert.equal(request.manual, manual);
    assert.match(JSON.stringify(request.detail), expected);
    assert.doesNotMatch(JSON.stringify(request.detail), /运行项目测试|proposedExecpolicy/);
    assert.match(result.answer, /已批准/);
  }
  assert.doesNotMatch(JSON.stringify(output), /PRIVATE_DIFF|npm test|example.org/);
});

test('missing, changed and withdrawn evidence cannot produce a native grant', async (t) => {
  const prompt = '测试文件权限';
  const absent = setup(t, (s) => s.replace("diff: 'PRIVATE_DIFF'", "diff: ''"));
  const result = await absent.run(
    { permission: 'ask', prompt },
    {
      approveNative: async () => assert.fail('patch missing'),
    },
  );
  assert.match(result.answer, /已拒绝/);
  const { run, spec } = setup(t, (s) => s.replace('/project/README.md', 'README.md'));
  const changed = await run(
    { permission: 'ask', prompt },
    {
      approveNative: async () => {
        writeFileSync(join(spec.cwd, 'README.md'), 'changed');
        return true;
      },
    },
  );
  assert.match(changed.answer, /已拒绝/);
  const fallback = await run({ permission: 'ask', prompt }, { approve: async () => true });
  assert.match(fallback.answer, /已拒绝/);
  let aborted = false;
  const cancelled = await run(
    { permission: 'ask', prompt: '测试撤回权限' },
    {
      approveNative: (_, signal) =>
        new Promise((done) =>
          signal.addEventListener('abort', () => {
            aborted = true;
            done(true);
          }),
        ),
    },
  );
  assert.equal(aborted, true);
  assert.doesNotMatch(cancelled.answer, /已批准/);
});

test('runner uses its bound worker IPC and cancels pending native decisions by request ID', async (t) => {
  const { BoundApproval } = await import('../dist/apps/runner/boundApproval.js');
  const { listen } = await import('../dist/packages/transport/ipc.js');
  const { setTimeout: delay } = await import('node:timers/promises');
  const jid = id(),
    binding = id(),
    pending = id(),
    cancel = new AbortController();
  const events = [];
  let request;
  const worker = await listen(async (msg) => {
    assert.equal(msg.id, jid);
    assert.equal(msg.binding_id, binding);
    events.push(msg.op);
    if (msg.op === 'native.open') {
      request = msg;
      return { approval_id: pending };
    }
    assert.equal(msg.approval_id, pending);
    assert.equal(msg.request_id, request.request_id);
    return { state: 'pending' };
  });
  t.after(() => worker.close());
  const queue = new BoundApproval(worker.path, jid, binding, (state) => {
    if (state.approval_id === pending) cancel.abort();
  });
  await assert.rejects(
    queue.native({ turn_id: id(), manual: false, detail: { command: 'echo test' } }, cancel.signal),
    /abort/i,
  );
  for (let i = 0; !events.includes('native.cancel') && i < 100; i++) await delay(10);
  assert.deepEqual(events, ['native.open', 'native.poll', 'native.cancel']);
  queue.close();
});

test('explicit human command checkpoints stay manual, and a subcommand cannot borrow its parent command', async () => {
  const { codexReview } = await import('../dist/packages/agents/codexReview.js');
  const method = 'item/commandExecution/requestApproval';
  const fields = { turnId: id(), itemId: id(), approvalId: id(), cwd: '/project' };
  const parent = { command: 'npm test' };
  assert.equal(codexReview(method, fields, parent, '/project'), undefined);
  const { request } = codexReview(
    method,
    { ...fields, kind: 'humanCommand', command: 'npm run build' },
    parent,
    '/project',
  );
  assert.equal(request.manual, true);
  assert.equal(request.detail.command, 'npm run build');
  assert.equal(request.detail.scope, undefined);
});

test('bound native requests travel from Codex runner to worker, server model and shared Web queue', async (t) => {
  const { Workstation } = await import('../dist/apps/client/workstation.js');
  const { setTimeout: delay } = await import('node:timers/promises');
  const { sha } = await import('../dist/packages/storage/common.js');
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'hub-native-')));
  const config = join(dir, 'control.json');
  writeFileSync(config, JSON.stringify({ remote_control: true, allow_yolo: true }));
  const executable = join(dir, 'codex');
  writeFileSync(executable, readFileSync(new URL('./fixtures/codex.cjs', import.meta.url)), {
    mode: 0o700,
  });
  const host = new Workstation('mac', dir, join(dir, 'state'), {
    codex: {
      executable,
      models: ['fixture-model'],
      efforts: ['high'],
      streaming: true,
      supports_steer: true,
      permission_modes: ['ask', 'read-only', 'full'],
    },
  });
  const control = await host.enableControl(
    { name: 'mac', url: 'wss://relay/ws', password: 'fixture', peers: { tz: 'paired' } },
    config,
  );
  const fingerprint = sha('fixture-model');
  control.store.reviews.service = { model: 'fixture-model', provider: 'example.org', fingerprint };
  const submissions = [];
  control.store.reviews.submit = async (...args) => {
    submissions.push(args.at(-1));
    return 'allow';
  };
  control.online();
  t.after(async () => {
    for (const job of host.jobs.active()) await host.route('web', 'job.stop', { id: job.id }, true);
    for (let i = 0; host.jobs.active().length && i < 200; i++) await delay(25);
    control.close();
    host.jobs.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const web = (action, args) => host.route('phone', action, { operation_id: id(), ...args }, true);
  const open = (reviewer) =>
    web('control.open', {
      workspace: dir,
      orchestrator: 'tz',
      confirmed: true,
      goal: 'Run tests',
      control_mode: 'workspace',
      allow_native_dev: true,
      reviewer,
      ...(reviewer === 'server' && { fingerprint }),
    });
  const start = ({ binding_id }, prompt) =>
    host.route('tz', 'control.codex', {
      method: 'agent.start',
      prompt,
      operation_id: id(),
      parent_job: id(),
      binding_id,
    });
  async function until(job, predicate) {
    for (let i = 0; i < 300; i++) {
      const status = host.jobs.status(job.id);
      if (predicate(status)) return status;
      assert(['queued', 'running'].includes(status.state), status.error ?? status.state);
      await delay(25);
    }
    assert.fail('native decision timed out');
  }
  const finished = async (job) => {
    const status = await until(job, (s) => s.state === 'done');
    assert.equal(status.approval_id, undefined);
    return host.jobs.result(job.id);
  };
  const model = await open('server');
  const command = await start(model, '测试权限请求');
  assert.match(await finished(command), /已批准/);
  assert.equal(submissions.length, 1);
  assert.equal(submissions[0].parameters.command, 'npm test');
  assert.doesNotMatch(JSON.stringify(submissions), /运行项目测试/);
  const turn = await start(model, '测试本轮权限');
  const active = await until(turn, (s) => !!s.approval_id);
  const { text, action_digest } = await web('approval.get', { id: active.approval_id });
  const material = JSON.parse(text);
  assert.equal(material.turn_wide, true);
  assert.equal(material.turn_id, active.turn_id);
  assert.equal(material.job_id, turn.id);
  assert.equal(submissions.length, 1);
  await web('approval.decide', { id: active.approval_id, action_digest, allow: true });
  assert.match(await finished(turn), /已批准/);
  const user = await open('user');
  const file = await start(user, '测试文件权限');
  const waiting = await until(file, (s) => !!s.approval_id);
  const patch = await web('approval.get', { id: waiting.approval_id });
  assert.match(patch.text, /PRIVATE_DIFF/);
  assert.doesNotMatch(JSON.stringify(host.jobs.read(file.id)), /PRIVATE_DIFF/);
  await web('control.revoke', { binding_id: user.binding_id });
  await assert.rejects(
    web('approval.decide', { id: waiting.approval_id, action_digest: patch.action_digest, allow: true }),
    /pending/,
  );
  assert.match(await finished(file), /已拒绝/);
  assert.equal(submissions.length, 1);
});
