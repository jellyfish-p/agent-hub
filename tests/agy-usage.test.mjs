import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { agy, readAgyQuota } from '../dist/packages/agents/agy.js';
import { agyUsage } from '../dist/packages/agents/agyUsage.js';

function fixture(t, ...flags) {
  const cwd = mkdtempSync(join(tmpdir(), 'hub-agy-'));
  t.after(() => rmSync(cwd, { force: true, recursive: true }));
  const executable = join(cwd, 'agy');
  writeFileSync(executable, readFileSync(new URL('./fixtures/agy.cjs', import.meta.url)), {
    mode: 0o700,
  });
  for (const flag of flags) writeFileSync(join(cwd, flag), '');
  return { cwd, executable };
}

test('agy usage reads native buckets, only exporting known labels and measured values', async (t) => {
  const { cwd, executable } = fixture(t);
  const read = () => readAgyQuota(executable, cwd);
  assert.deepEqual(await read(), [
    { label: 'Gemini · 每周', used_percent: 25, reset_at: 1893456000 },
    { label: 'Gemini · 5 小时', used_percent: 60 },
  ]);
  const groups = [
    { name: 'private', buckets: [{ window: 'weekly', remaining_fraction: 1 }] },
    {
      name: 'Gemini Models',
      buckets: [
        { window: 'weekly', remaining_amount: 42 },
        { window: '5h', disabled: true, remaining_fraction: 0 },
        { window: '5h' },
      ],
    },
    {
      name: 'Claude and GPT models',
      description: 'private',
      buckets: [
        { window: '5h', remaining_fraction: 0, reset_time: 'unknown' },
        { window: 'weekly', remaining_fraction: 1 },
        { window: 'private', remaining_fraction: 0.1 },
        { window: 'weekly', remaining_fraction: '0.1' },
        { window: '5h', remaining_fraction: 1.01 },
        null,
      ],
    },
  ];
  const result = {
    status: 'SUCCESS',
    command: { name: 'usage', data: { groups } },
    conversation_id: 'private',
    usage: { total_tokens: 5000 },
  };
  const path = join(cwd, 'quota.json');
  writeFileSync(path, JSON.stringify(result));
  assert.deepEqual(await read(), [
    { label: 'Gemini · 每周', remaining: 42 },
    { label: 'Claude / GPT · 5 小时', used_percent: 100 },
    { label: 'Claude / GPT · 每周', used_percent: 0 },
  ]);
  for (const invalid of [
    JSON.stringify({ ...result, status: 'ERROR' }),
    'private',
    ' '.repeat(70000) + JSON.stringify(result),
  ]) {
    writeFileSync(path, invalid);
    assert.deepEqual(await read(), []);
  }
  writeFileSync(path, JSON.stringify(result));
  writeFileSync(join(cwd, 'legacy'), '');
  assert.deepEqual(await read(), []);
  assert.deepEqual(await readAgyQuota(join(cwd, 'missing'), cwd), []);
});

async function snapshots(t, ...flags) {
  const usage = [];
  const spec = {
    ...fixture(t, ...flags),
    agent: 'agy',
    session: 'fixture-acp-session',
    prompt: 'hello',
    model: 'fixture-model',
    effort: 'high',
    images: [],
    supports_steer: true,
  };
  let steer, receipt;
  await agy(spec, {
    signal: AbortSignal.timeout(8000),
    emit() {},
    onSteer(handler) {
      steer = handler;
    },
    publish(fields) {
      if (fields.usage) usage.push(fields.usage);
      if (fields.turn_id && flags.includes('steer'))
        receipt = steer({ key: 'k', turn: fields.turn_id, images: [], prompt: 'more', summary: 'more' });
    },
  });
  if (receipt) assert.equal((await receipt).delivery, 'confirmed');
  return usage;
}

test('agy ignores replayed and foreign context while accounting for this task and its steer', async (t) => {
  assert.deepEqual(await snapshots(t, 'no-usage'), []);
  const first = { context_used: 3200, context_limit: 128000 };
  const totals = {
    input_tokens: 130,
    output_tokens: 25,
    cached_tokens: 40,
    reasoning_tokens: 7,
    total_tokens: 155,
  };
  assert.deepEqual(await snapshots(t), [first, { ...first, ...totals }]);
  const updates = await snapshots(t, 'steer', 'deferred');
  assert.deepEqual(
    updates.map((u) => u.context_used),
    [3200, 3000, 3000, 3100, 3100],
  );
  assert.deepEqual(updates.at(-2), { ...first, context_used: 3100, ...totals });
  assert.deepEqual(updates.at(-1), {
    ...first,
    context_used: 3100,
    ...totals,
    input_tokens: 145,
    output_tokens: 30,
    total_tokens: 175,
  });
});

test('agy skips invalid or missing counters and never infers a task total from context', () => {
  const updates = [];
  const usage = agyUsage({ publish: ({ usage }) => updates.push(usage) });
  usage.context({ used: -1, size: 100 });
  usage.context({ used: 1, size: 0 });
  usage.context({ used: '1', size: 100 });
  usage.prompt({ inputTokens: '1', outputTokens: 1.5, totalTokens: Number.MAX_SAFE_INTEGER + 1 });
  usage.context({ used: 0, size: 100 });
  usage.context({ used: 0, size: 100 });
  usage.prompt({ thoughtTokens: 0, inputTokens: 42 });
  assert.deepEqual(updates, [
    { context_used: 0, context_limit: 100 },
    { context_used: 0, context_limit: 100, input_tokens: 42, reasoning_tokens: 0 },
  ]);
});

test('agy does not count partial totals after a steer with missing counters', () => {
  for (const missing of [undefined, { inputTokens: 16, outputTokens: 7 }]) {
    const updates = [];
    const tracker = agyUsage({ publish: ({ usage }) => updates.push(usage) });
    tracker.context({ used: 5, size: 100 });
    tracker.prompt({ inputTokens: 15, outputTokens: 5, totalTokens: 20 });
    tracker.prompt(missing);
    assert.equal(updates.at(-1).total_tokens, undefined);
    tracker.prompt({ inputTokens: 5, outputTokens: 5, totalTokens: 10 });
    assert.equal(updates.at(-1).total_tokens, undefined);
    assert.equal(updates.at(-1).context_used, 5);
  }
});
