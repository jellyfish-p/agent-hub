import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { runAgent } from '../dist/packages/agents/index.js';

async function simulate(t, agent, records, streaming = true, supports_steer = false) {
  const cwd = mkdtempSync(join(tmpdir(), 'hub-usage-'));
  t.after(() => rmSync(cwd, { force: true, recursive: true }));
  const executable = join(cwd, 'fixture');
  const output = records.map((record) => JSON.stringify(record)).join('\n') + '\n';
  writeFileSync(
    executable,
    `#!/usr/bin/env node
    process.stdin.once('data', () => process.stdout.write(${JSON.stringify(output)}));
    `,
    { mode: 0o700 },
  );
  const spec = {
    agent,
    cwd,
    executable,
    streaming,
    supports_steer,
    model: 'example',
    prompt: 'test',
    effort: '',
    session: 'previous',
    images: [],
  };
  const updates = [];
  const result = await runAgent(spec, {
    signal: AbortSignal.timeout(10000),
    emit() {},
    started() {},
    publish: (fields) => updates.push(fields),
    onSteer() {},
  });
  assert.equal(result.answer, 'ok');
  assert(!JSON.stringify(updates).includes('private'));
  const status = Object.assign({}, ...updates);
  return { ...status, updates };
}

const claudeResult = {
  type: 'result',
  uuid: 'turn',
  result: 'ok',
  usage: {
    input_tokens: 20,
    output_tokens: 5,
    cache_creation_input_tokens: 3,
    cache_read_input_tokens: 40,
  },
  modelUsage: { example: { contextWindow: 10000, inputTokens: 3000 } },
};
const claudeTotals = {
  input_tokens: 63,
  cached_tokens: 40,
  output_tokens: 5,
  total_tokens: 68,
  context_limit: 10000,
};

test('Claude streams publish current prompt size and native quota windows, including bidirectional mode', async (t) => {
  const message = {
    id: 'm',
    model: 'example',
    usage: {
      input_tokens: 10,
      cache_read_input_tokens: 4,
      cache_creation_input_tokens: 1,
      output_tokens: 1,
    },
  };
  const quota = (rateLimitType, utilization, resetsAt) => ({
    type: 'rate_limit_event',
    rate_limit_info: { rateLimitType, utilization, resetsAt, detail: 'private' },
  });
  const records = [
    quota('five_hour', 0.2025, 1800000000),
    quota('seven_day', 0.5, 1800000000000),
    quota('five_hour', '0.75'),
    quota('seven_day', 3),
    quota('five_hour', undefined),
    { type: 'stream_event', event: { type: 'message_start', message } },
    { type: 'assistant', message },
    { type: 'assistant', message: { usage: { input_tokens: 999 } }, parent_tool_use_id: 'nested' },
    { ...claudeResult, modelUsage: { ...claudeResult.modelUsage, other: { contextWindow: 30 } } },
    quota('seven_day_opus', 0),
  ];
  for (const steer of [true, false]) {
    const status = await simulate(t, 'claude', records, true, steer);
    assert.deepEqual(
      status.updates.filter((u) => u.usage).map((u) => u.usage),
      [{ context_used: 15 }, { ...claudeTotals, context_used: 15 }],
    );
    assert.deepEqual(
      status.updates.flatMap((u) => u.quota ?? []),
      [
        { label: '5 小时', used_percent: 20.25, reset_at: 1800000000 },
        { label: '7 天', used_percent: 50 },
        { label: 'Opus · 7 天', used_percent: 0 },
      ],
    );
  }
});

test('Claude only accumulates distinct result turns, never treating restored modelUsage as new spend or context', async (t) => {
  assert.deepEqual((await simulate(t, 'claude', [claudeResult], false)).usage, claudeTotals);
  const status = await simulate(t, 'claude', [
    claudeResult,
    claudeResult,
    { ...claudeResult, uuid: 'next' },
  ]);
  assert.deepEqual(status.usage, {
    ...claudeTotals,
    input_tokens: 126,
    output_tokens: 10,
    cached_tokens: 80,
    total_tokens: 136,
  });
});

test('Gemini uses the stream rollup once or combines the JSON model counters', async (t) => {
  const models = {
    a: { tokens: { prompt: 8, candidates: 5, thoughts: 4, cached: 3, total: 17 } },
    b: { tokens: { prompt: 3, candidates: 2, thoughts: 0, cached: 1, total: 5 } },
  };
  const aggregate = { input_tokens: 11, output_tokens: 7, total_tokens: 22, cached: 4, models };
  const stream = await simulate(t, 'gemini', [
    { type: 'message', role: 'assistant', content: 'ok' },
    { type: 'result', status: 'success', stats: aggregate },
  ]);
  assert.deepEqual(stream.usage, {
    input_tokens: 11,
    output_tokens: 7,
    total_tokens: 22,
    cached_tokens: 4,
  });
  const json = await simulate(t, 'gemini', [{ response: 'ok', stats: { models } }], false);
  assert.deepEqual(json.usage, { ...stream.usage, output_tokens: 11, reasoning_tokens: 4 });
});

test('OpenCode sums distinct steps and reports just the last step as current context', async (t) => {
  const step = (id, input) => ({
    type: 'step_finish',
    part: { id, tokens: { input, output: 3, reasoning: 2, cache: { read: 4, write: 1 } } },
  });
  const records = [step('a', 20), step('a', 20), step('b', 5), { type: 'text', part: { text: 'ok' } }];
  for (const streaming of [true, false]) {
    const status = await simulate(t, 'opencode', records, streaming);
    assert.deepEqual(status.usage, {
      context_used: 15,
      input_tokens: 35,
      output_tokens: 10,
      reasoning_tokens: 4,
      cached_tokens: 8,
      total_tokens: 45,
    });
  }
});

test('Ollama uses the final evaluation counts in both response modes', async (t) => {
  const result = { done: true, message: { content: 'ok' }, prompt_eval_count: 21, eval_count: 4 };
  t.mock.method(globalThis, 'fetch', async () => Response.json(result));
  for (const streaming of [true, false]) {
    const status = await simulate(t, 'ollama', [], streaming);
    assert.deepEqual(status.usage, {
      context_used: 25,
      input_tokens: 21,
      output_tokens: 4,
      total_tokens: 25,
    });
  }
});

test('Codex exec reports turn usage with cache and reasoning already included', async (t) => {
  const status = await simulate(
    t,
    'codex',
    [
      { type: 'item.completed', item: { type: 'agent_message', text: 'ok' } },
      {
        type: 'turn.completed',
        usage: {
          input_tokens: 15,
          cached_input_tokens: 8,
          output_tokens: 6,
          reasoning_output_tokens: 3,
          other: 'private',
        },
      },
    ],
    false,
  );
  assert.deepEqual(status.usage, {
    input_tokens: 15,
    cached_tokens: 8,
    output_tokens: 6,
    reasoning_tokens: 3,
    total_tokens: 21,
  });
});

test('malformed or missing counters do not break answers or fabricate token totals', async (t) => {
  const bad = await simulate(
    t,
    'claude',
    [
      {
        type: 'result',
        result: 'ok',
        modelUsage: { example: { contextWindow: 0 } },
        usage: { input_tokens: '2', output_tokens: -1, cache_read_input_tokens: 1.5 },
      },
    ],
    false,
  );
  assert.equal(bad.usage, undefined);
  const partial = await simulate(
    t,
    'gemini',
    [
      {
        response: 'ok',
        stats: { models: { example: { tokens: { prompt: 0, total: 1e30 } }, other: null } },
      },
    ],
    false,
  );
  assert.deepEqual(partial.usage, { input_tokens: 0 });
});
