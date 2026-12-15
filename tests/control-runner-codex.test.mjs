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
  for (const field of [
    "cwd: '/unexpected'",
    "runtimeWorkspaceRoots:['/other']",
    'sandbox:{ type, networkAccess:true }',
    'sandbox:{ type, excludeSlashTmp:false }',
  ]) {
    const { run } = setup(t, (s) =>
      s.replace(
        "sandbox: { type: existsSync(join(__dirname, 'ignore-sandbox')) ? 'dangerFullAccess' : type },",
        'sandbox:{type}, ' + field + ',',
      ),
    );
    await assert.rejects(run({ permission: 'ask', session }), /workspace or sandbox/);
  }
});
