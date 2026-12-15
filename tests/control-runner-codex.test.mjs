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
