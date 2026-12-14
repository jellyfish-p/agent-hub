import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { runAgent } from '../dist/packages/agents/index.js';
import { claudeModes, claudePermissionArgs } from '../dist/packages/agents/nativePermissions.js';

function fixture(t, agent, permission, markers = ['review']) {
  const cwd = mkdtempSync(join(tmpdir(), 'hub-review-'));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const executable = join(cwd, agent);
  writeFileSync(executable, readFileSync(new URL(`./fixtures/${agent}.cjs`, import.meta.url)), {
    mode: 0o700,
  });
  for (const marker of markers) writeFileSync(join(cwd, marker), '');
  const spec = {
    cwd,
    agent,
    executable,
    prompt: 'fixture',
    session: null,
    model: agent === 'claude' ? 'sonnet' : 'fixture-model',
    effort: 'high',
    streaming: true,
    supports_steer: true,
    permission_prompt: agent === 'claude',
    images: [],
    permission,
  };
  const reviews = [];
  const log = [];
  const hooks = {
    signal: AbortSignal.timeout(5000),
    started() {},
    publish() {},
    onSteer() {},
    emit(text) {
      log.push(text);
    },
    async approve(request) {
      reviews.push(request);
      return true;
    },
  };
  function read(name) {
    const file = join(cwd, name);
    return existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')) : undefined;
  }
  return { spec, hooks, log, reviews, read };
}

test('Claude modes reflect help, including the newer manual alias and legacy streams', () => {
  const help =
    '--permission-mode <mode> (choices: "manual", "auto", "acceptEdits", "plan", "dontAsk", "bypassPermissions", "unknown")\n  --permission-prompt-tool <tool>';
  const modes = ['default', 'auto', 'acceptEdits', 'plan', 'dontAsk', 'bypassPermissions'];
  assert.deepEqual(claudeModes(help, true), modes);
  assert.deepEqual(claudeModes('Usage example --permission-mode auto\n  ' + help, true), modes);
  assert.deepEqual(claudeModes(help, false), modes.slice(1));
  assert.deepEqual(claudeModes('--permission-mode (choices: default, plan)', true), ['plan']);
  assert.deepEqual(claudeModes('--other-mode auto', true), []);
  assert.deepEqual(claudePermissionArgs({}), []);
  for (const permission of modes.slice(1)) {
    assert.deepEqual(claudePermissionArgs({ permission }), ['--permission-mode', permission]);
  }
  assert.throws(() => claudePermissionArgs({ permission: 'unknown' }));
  assert.throws(() => claudePermissionArgs({ permission: 'default' }));
});

test('Claude routes a one-time stdin approval without applying suggested permission changes', async (t) => {
  const { spec, hooks, reviews, read, log } = fixture(t, 'claude', 'default');
  spec.session = 'resumed';
  const { answer } = await runAgent(spec, hooks);
  assert.equal(answer, 'reviewed');
  const args = read('claude-flags');
  assert.equal(args[args.indexOf('--permission-mode') + 1], 'default');
  assert.equal(args[args.indexOf('--permission-prompt-tool') + 1], 'stdio');
  assert.equal(reviews.length, 1);
  assert.match(reviews[0].title, /Bash/);
  assert.match(reviews[0].detail, /ls example/);
  assert.deepEqual(read('decision'), { behavior: 'allow', updatedInput: { command: 'ls example' } });
  assert.doesNotMatch(log.join(''), /ls example/);
});

test('Claude denies on missing reviewer and drops control requests cancelled by the CLI', async (t) => {
  const unattended = fixture(t, 'claude', 'acceptEdits');
  delete unattended.hooks.approve;
  await runAgent(unattended.spec, unattended.hooks);
  assert.equal(unattended.read('decision').behavior, 'deny');
  const cancelled = fixture(t, 'claude', 'default', ['review', 'cancel']);
  let signal;
  cancelled.hooks.approve = (_, pending) => {
    signal = pending;
    return new Promise((resolve) => pending.addEventListener('abort', () => resolve(true)));
  };
  const { answer } = await runAgent(cancelled.spec, cancelled.hooks);
  assert.equal(answer, 'cancelled');
  assert(signal.aborted);
  assert.equal(cancelled.read('decision'), undefined);
});

test('agy limits a manual decision to one call, even with local Full Access enabled', async (t) => {
  for (const mode of ['ask', 'sandbox', 'deny']) {
    const { spec, hooks, log, reviews, read } = fixture(t, 'agy', mode);
    spec.full_access = true;
    await runAgent(spec, hooks);
    assert.equal(read('flags').includes('--dangerously-skip-permissions'), false);
    assert.equal(read('flags').includes('--sandbox'), mode === 'sandbox');
    assert.equal(reviews.length, mode === 'deny' ? 0 : 1);
    if (mode !== 'deny') assert.match(reviews[0].detail, /ls example/);
    assert.doesNotMatch(log.join(''), /ls example/);
    assert.deepEqual(read('decision'), {
      outcome: 'selected',
      optionId: mode === 'deny' ? 'no' : 'yes',
    });
  }
});

test('agy rejects other sessions, persistent-only offers and unauthorized Full Access', async (t) => {
  for (const marker of ['wrong-session', 'always-only']) {
    const { spec, hooks, reviews, read } = fixture(t, 'agy', 'ask', ['review', marker]);
    await runAgent(spec, hooks);
    assert.deepEqual(reviews, []);
    assert.deepEqual(
      read('decision'),
      marker === 'wrong-session' ? { outcome: 'cancelled' } : { outcome: 'selected', optionId: 'no' },
    );
  }
  const { spec, hooks, read } = fixture(t, 'agy', 'full', []);
  await assert.rejects(runAgent(spec, hooks), /requires local/);
  assert.equal(read('flags'), undefined);
  await runAgent({ ...spec, full_access: true }, hooks);
  assert(read('flags').includes('--dangerously-skip-permissions'));
});
