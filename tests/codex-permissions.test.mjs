import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { codex, listCodexModels } from '../dist/packages/agents/codex.js';

function setup(t) {
  const cwd = mkdtempSync(join(tmpdir(), 'hub-codex-approval-'));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const executable = join(cwd, 'codex');
  writeFileSync(executable, readFileSync(new URL('./fixtures/codex.cjs', import.meta.url)), {
    mode: 0o700,
  });
  const spec = {
    cwd,
    executable,
    agent: 'codex',
    model: 'fixture-model',
    effort: 'high',
    prompt: '当前权限',
    images: [],
    session: null,
    permission: 'ask',
  };
  return {
    flag: (name) => writeFileSync(join(cwd, name), ''),
    list: () => listCodexModels(executable, cwd),
    run: (overrides, approve) =>
      codex(
        { ...spec, ...overrides },
        {
          approve,
          signal: AbortSignal.timeout(5000),
          emit() {},
          publish() {},
          onSteer() {},
        },
      ),
  };
}

test('Codex respects managed profiles and native reviewer support independently of model discovery', async (t) => {
  const { list, flag } = setup(t);
  assert.deepEqual((await list()).permission_modes, ['ask', 'auto', 'read-only', 'full']);
  flag('no-review');
  flag('restricted');
  assert.deepEqual((await list()).permission_modes, ['ask', 'read-only']);
  flag('deny-read-only');
  flag('fail-codex-catalog');
  const result = await list();
  assert.deepEqual(result.permission_modes, ['ask']);
  assert(result.unavailable);
  assert.deepEqual(result.data, []);
});

test('Codex maps each permission mode on new or resumed threads and rejects silent substitutions', async (t) => {
  const { run, flag } = setup(t);
  const { session, answer } = await run({ permission: 'full' });
  assert.equal(answer, 'full');
  for (const permission of ['ask', 'auto', 'read-only']) {
    assert.deepEqual(await run({ permission, session }), { answer: permission, session });
  }
  flag('ignore-reviewer');
  await assert.rejects(run({ permission: 'auto', session }), /did not apply/);
  flag('ignore-sandbox');
  await assert.rejects(run({ permission: 'ask' }), /did not apply/);
});

test('Codex sends only individual Web decisions, with per-turn scope on permission grants', async (t) => {
  const { run } = setup(t);
  for (const [prompt, detail, allow] of [
    ['测试权限请求', /npm test/, true],
    ['测试文件权限', /README\.md/, false],
    ['测试网络权限', /https:\/\/example\.org/, true],
    ['测试本轮权限', /network/, true],
    ['测试本轮权限', /network/, false],
  ]) {
    const requests = [];
    const { answer } = await run({ prompt }, async (request) => {
      requests.push(request);
      return allow;
    });
    assert.equal(requests.length, 1);
    assert.match(requests[0].detail, detail);
    assert.doesNotMatch(requests[0].detail, /PRIVATE_DIFF/);
    assert.match(answer, allow ? /已批准本次操作/ : /已拒绝本次操作/);
  }
});

test('Codex refuses stale, oversized, suppressed or unanswerable requests and withdraws resolved prompts', async (t) => {
  const { run } = setup(t);
  for (const options of [
    { prompt: '测试权限请求', permission: 'read-only' },
    { prompt: '测试过期权限' },
    { prompt: '测试超长权限' },
  ]) {
    const { answer } = await run(options, async () => assert.fail('Unexpected approval prompt'));
    assert.match(answer, /已拒绝本次操作/);
  }
  assert.match((await run({ prompt: '测试权限请求' })).answer, /已拒绝本次操作/);
  let withdrawn = false;
  const { answer } = await run(
    { prompt: '测试撤回权限' },
    (_, signal) =>
      new Promise((done) =>
        signal.addEventListener(
          'abort',
          () => {
            withdrawn = true;
            done(true);
          },
          { once: true },
        ),
      ),
  );
  assert(withdrawn);
  assert.doesNotMatch(answer, /已批准本次操作/);
});
