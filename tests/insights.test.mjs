import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { Quotas } from '../dist/apps/client/quotas.js';
import { Workstation } from '../dist/apps/client/workstation.js';
import { tokenSnapshot, quotaWindows } from '../dist/packages/agents/metrics.js';
import { id } from '../dist/packages/protocol/index.js';
import { usagePeriods } from '../dist/packages/protocol/jobs.js';
import { Jobs } from '../dist/packages/storage/jobs.js';

function setup(t) {
  const cwd = mkdtempSync(join(tmpdir(), 'hub-insights-'));
  const executable = join(cwd, 'codex');
  writeFileSync(executable, readFileSync(new URL('./fixtures/codex.cjs', import.meta.url)), {
    mode: 0o700,
  });
  const state = join(cwd, 'state');
  const host = new Workstation('desk', cwd, state, {
    codex: { executable, supports_steer: true, efforts: ['high'], permission_modes: ['read-only'] },
    claude: {},
  });
  t.after(() => {
    host.jobs.close();
    rmSync(cwd, { recursive: true, force: true });
  });
  return { host, web: (action, args) => host.route('web', action, args, true) };
}

test('overview uses calendar boundaries and includes the full history without exposing private data', async (t) => {
  const { host, web } = setup(t);
  const periods = usagePeriods(new Date(2026, 0, 3, 15));
  assert.deepEqual(
    periods.map((p) => p.day),
    ['2025-12-28', '2025-12-29', '2025-12-30', '2025-12-31', '2026-01-01', '2026-01-02', '2026-01-03'],
  );
  const create = (started, extra = {}) => {
    const job = {
      kind: 'agent',
      agent: 'claude',
      owner: 'web',
      device: 'desk',
      id: id(),
      version: id(),
      started,
      state: 'done',
      title: 'Task',
      pid: 123,
      session: 'secret',
      files: [{ path: 'secret' }],
      ...extra,
    };
    host.jobs.create(job, { prompt: 'secret' });
    return job;
  };
  create(periods[0].start - 1, { usage: { total_tokens: 9999 } });
  create(periods[0].start, { usage: { total_tokens: 0 } });
  create(periods[1].start);
  for (let i = 0; i < 105; i++) create(periods[6].start + i, { usage: { total_tokens: 1 } });
  const job = create(periods[6].end - 1, { usage: { total_tokens: 5 } });
  host.jobs.save({ ...job, usage: { total_tokens: 20 } });
  create(periods[6].start + 200);
  create(periods[6].start + 300, { kind: 'terminal', interactive: true, title: 'secret' });
  create(periods[6].start + 400, { kind: 'terminal', title: 'verify' });
  const { days, recent } = await web('usage.summary', { periods });
  assert.deepEqual(days[0], { day: periods[0].day, tasks: 1, measured: 1, total_tokens: 0 });
  assert.deepEqual(days[1], { day: periods[1].day, tasks: 1, measured: 0 });
  assert.deepEqual(days[2], { day: periods[2].day, tasks: 0, measured: 0 });
  assert.deepEqual(days[6], { day: periods[6].day, tasks: 107, measured: 106, total_tokens: 125 });
  assert.equal(recent.length, 8);
  assert.equal(recent[0].id, job.id);
  assert.equal(recent[0].pid, null);
  assert.equal(recent[1].title, 'verify');
  assert.doesNotMatch(JSON.stringify(recent), /secret/);
  await assert.rejects(web('usage.summary', { periods: [] }), /seven/);
  periods[1].start++;
  await assert.rejects(web('usage.summary', { periods }), /Invalid calendar/);
  for (const action of ['usage.summary', 'usage.quota'])
    await assert.rejects(host.route('other', action, {}), /Web login/);
  await assert.rejects(web('usage.quota', { agent: '__proto__' }), /Unknown agent/);
});

test('runner persists metering without attaching account events to the job', async (t) => {
  const { host, web } = setup(t);
  const readQuota = () => web('usage.quota', { agent: 'codex' });
  assert.deepEqual(
    (await readQuota()).windows.map((w) => w.used_percent),
    [25, 60],
  );
  const job = await web('agent.start', {
    prompt: '测试用量',
    agent: 'codex',
    effort: 'high',
    model: 'fixture-model',
  });
  let status;
  for (let i = 0; i < 80; i++) {
    status = host.jobs.status(job.id);
    if (status.ended) break;
    await delay(75);
  }
  assert.equal(status.state, 'done', status.error);
  assert.equal(status.usage.context_used, 2500);
  assert.equal(status.usage.total_tokens, 3500);
  assert(!Object.hasOwn(status, 'quota'));
  const result = await web('usage.summary', { periods: usagePeriods() });
  assert.deepEqual(result.recent[0].usage, status.usage);
  assert.equal(
    result.days.reduce((n, d) => n + (d.total_tokens ?? 0), 0),
    3500,
  );
  assert.deepEqual(
    (await readQuota()).windows.map((w) => w.used_percent),
    [26, 60],
  );
  const db = new Jobs(host.state);
  try {
    assert.equal(db.quotaEvents('codex')[0].window.used_percent, 26);
    assert.deepEqual(db.quotaEvents('claude'), []);
  } finally {
    db.close();
  }
});

test('metering discards extraneous account data and distinguishes zero from missing measurements', () => {
  assert.deepEqual(
    tokenSnapshot({ context_used: 0, context_limit: 0, output_tokens: -1, account: 'secret' }),
    { context_used: 0 },
  );
  assert.equal(tokenSnapshot({ input_tokens: Infinity, total_tokens: NaN }), undefined);
  assert.deepEqual(
    quotaWindows([
      { label: 'test', used_percent: 0, remaining: 0, limit: 1, account: 'secret' },
      { label: 'bad', used_percent: 101 },
      { label: 'negative', remaining: -1 },
    ]),
    [{ label: 'test', used_percent: 0, remaining: 0, limit: 1 }],
  );
});

test('quota probes coalesce, respect refresh cooldown and flag stale snapshots after failures', async (t) => {
  const { host, web } = setup(t);
  let calls = 0;
  const quotas = new Quotas(host.jobs, host.project, {
    agy: async () => {
      calls++;
      if (calls > 1) throw Error('unavailable');
      return [{ label: 'Test', remaining: 0 }];
    },
  });
  const read = (refresh = false) => quotas.read('agy', { executable: 'fixture' }, refresh);
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
  const [a, b] = await Promise.all([read(), read(true)]);
  assert.deepEqual(a, b);
  assert.equal(a.stale, false);
  await read(true);
  t.mock.timers.tick(11000);
  await read();
  assert.equal(calls, 1);
  const failed = await read(true);
  assert.equal(calls, 2);
  assert.deepEqual(failed, { ...a, stale: true });
  assert.deepEqual(await web('usage.quota', { agent: 'claude' }), { windows: [] });
  host.jobs.recordQuota('claude', [{ label: 'week', used_percent: 0 }]);
  const live = await web('usage.quota', { agent: 'claude' });
  assert.equal(live.stale, false);
  t.mock.timers.tick(301000);
  assert.equal((await web('usage.quota', { agent: 'claude' })).stale, true);
});
