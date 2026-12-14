import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { codex, readCodexQuota } from '../dist/packages/agents/codex.js';
import { codexQuota, CodexUsage } from '../dist/packages/agents/codexUsage.js';

function setup(t) {
  const cwd = mkdtempSync(join(tmpdir(), 'hub-codex-usage-'));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const executable = join(cwd, 'codex');
  writeFileSync(executable, readFileSync(new URL('./fixtures/codex.cjs', import.meta.url)), {
    mode: 0o700,
  });
  return {
    flag: (file) => writeFileSync(join(cwd, file), ''),
    read: () => readCodexQuota(executable, cwd),
    async run(session = null) {
      const usage = [];
      const quota = [];
      const result = await codex(
        {
          agent: 'codex',
          cwd,
          executable,
          session,
          prompt: '测试用量',
          images: [],
          permission: 'read-only',
          model: 'fixture-model',
          effort: 'high',
        },
        {
          signal: AbortSignal.timeout(5000),
          emit() {},
          onSteer() {},
          publish(fields) {
            if (fields.usage) usage.push(fields.usage);
            if (fields.quota) quota.push(fields.quota);
          },
        },
      );
      assert.match(result.answer, /^测试用量/);
      return { session: result.session, usage, quota };
    },
  };
}

test('Codex reads quota without starting a thread, deduplicates buckets and isolates failures', async (t) => {
  const { read, run, flag } = setup(t);
  assert.deepEqual(await read(), [
    { label: '5 小时', used_percent: 25, reset_at: 1900000000 },
    { label: '7 天', used_percent: 60, reset_at: 1900500000 },
  ]);
  flag('fail-codex-quota');
  assert.deepEqual(await read(), []);
  assert.equal((await run()).usage.at(-1).total_tokens, 3500);
});

test('Codex publishes current context separately from task totals, with or without a resume replay', async (t) => {
  const { run, flag } = setup(t);
  const result = await run();
  assert.deepEqual(result.usage, [
    {
      context_used: 1000,
      context_limit: 10000,
      input_tokens: 900,
      output_tokens: 100,
      cached_tokens: 200,
      reasoning_tokens: 20,
      total_tokens: 1000,
    },
    {
      context_used: 2500,
      context_limit: 10000,
      input_tokens: 3000,
      output_tokens: 500,
      cached_tokens: 800,
      reasoning_tokens: 100,
      total_tokens: 3500,
    },
  ]);
  assert.deepEqual(result.quota, [[{ label: '5 小时', used_percent: 26, reset_at: 1900000000 }]]);
  assert.deepEqual(await run(result.session), result);
  flag('codex-replay');
  assert.deepEqual(await run(result.session), result);
});

test('Codex subtracts replayed history even if the first observation covers multiple calls', () => {
  const meter = new CodexUsage(true);
  meter.restore({ total: { totalTokens: 9000 } });
  assert.deepEqual(
    meter.update({
      total: { totalTokens: 13000 },
      last: { totalTokens: 3000 },
      modelContextWindow: 8000,
    }),
    { context_used: 3000, context_limit: 8000, total_tokens: 4000 },
  );
  assert.deepEqual(
    meter.update({ total: { totalTokens: 14000, inputTokens: -1 }, last: { totalTokens: 1000 } }),
    { context_used: 1000, context_limit: 8000, total_tokens: 5000 },
  );
});

test('Codex only exposes safe numeric quota fields and skips invalid or unlimited values', () => {
  assert.deepEqual(
    codexQuota({
      rateLimitsByLimitId: {
        codex: {
          primary: { usedPercent: 0, resetsAt: 'PRIVATE' },
          secondary: { usedPercent: 101 },
          credits: { hasCredits: true, unlimited: false, balance: '1.25' },
          individualLimit: { limit: '12', used: '3', unit: 'usd', resetsAt: 1900000000 },
        },
        codex_other: {
          primary: { usedPercent: 12, windowDurationMins: 15 },
          credits: { hasCredits: true, unlimited: true, balance: '9' },
          individualLimit: { limit: 'unlimited', used: '3' },
        },
        PRIVATE: { primary: { usedPercent: -1 }, secondary: { usedPercent: 'PRIVATE' } },
      },
    }),
    [
      { label: '主额度', used_percent: 0 },
      { label: '积分余额', remaining: 1.25, unit: 'credit' },
      { label: '个人限额', remaining: 9, limit: 12, unit: 'usd', reset_at: 1900000000 },
      { label: 'codex_other · 15 分钟', used_percent: 12 },
    ],
  );
});

test('Codex preserves primary and distinct anonymous buckets with the same window length', () => {
  const limits = (usedPercent) => ({ primary: { usedPercent, windowDurationMins: 300 } });
  const windows = codexQuota({
    rateLimits: limits(12.5),
    rateLimitsByLimitId: { PRIVATE_1: limits(1), PRIVATE_2: limits(2) },
  });
  assert.deepEqual(
    windows.map((entry) => entry.used_percent),
    [12.5, 1, 2],
  );
  assert.equal(new Set(windows.map((entry) => entry.label)).size, 3);
  assert.doesNotMatch(JSON.stringify(windows), /PRIVATE/);
});
