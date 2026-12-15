import assert from 'node:assert/strict';
import test from 'node:test';
import { waitMany } from '../dist/apps/mcp/wait.js';
const jobs = ['tz', 'mac'].map((device, i) => ({ device, id: device + '-job', offset: i }));
const signal = new AbortController().signal;
test('parallel waits return manual approvals before other devices finish', async () => {
  const result = await waitMany(
    jobs,
    'all',
    120,
    async (job, params) => {
      assert.equal(params.offset, job.offset);
      if (job.device === 'tz') return new Promise(() => {});
      return { offset: 4, status: { state: 'running', approval_id: 'approval' } };
    },
    signal,
  );
  assert.equal(result[1].page.status.approval_id, 'approval');
  assert.equal(result[0].offset, 0);
});
test('120 second wait slices polls at 12 seconds and preserves device errors', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: 100 });
  let calls = 0;
  const result = await waitMany(
    jobs,
    'all',
    120,
    async (job, params) => {
      if (job.device === 'mac') throw Error('offline');
      calls++;
      if (params.version) {
        assert(params.wait_ms <= 12000);
        t.mock.timers.tick(params.wait_ms);
      }
      return { offset: calls, status: { state: 'running', version: 'version' } };
    },
    signal,
  );
  assert.equal(calls, 11);
  assert.equal(result[0].page.status.state, 'running');
  assert.equal(result[1].error, 'offline');
});
test('wait deadline also covers a stalled first read and any skips failed devices', async () => {
  const timeout = await waitMany(jobs, 'all', 0.01, () => new Promise(() => {}), signal);
  assert(timeout.every((row) => row.error));
  const result = await waitMany(
    jobs,
    'any',
    2,
    async (job) => {
      if (job.device === 'tz') throw Error('offline');
      await new Promise((r) => setTimeout(r, 10));
      return { offset: 3, status: { state: 'done' } };
    },
    signal,
  );
  assert.equal(result[0].error, 'offline');
  assert.equal(result[1].page.status.state, 'done');
});
test('zero timeout gets a snapshot of each job and preserves the first output while long polling', async () => {
  const read = async (job) => {
    await new Promise((r) => setTimeout(r, 5));
    return { offset: job.offset + 1, output: 'a', status: { state: 'running', version: 'a' } };
  };
  const rows = await waitMany(jobs, 'all', 0, read, signal);
  assert(rows.every((row) => row.page?.output === 'a'));
  const [result] = await waitMany(
    [jobs[0]],
    'any',
    1,
    async (job, args) =>
      args.version ? { offset: 2, output: 'b', status: { state: 'done' } } : read(job),
    signal,
  );
  assert.equal(result.page.output, 'a');
  assert.equal(result.page.more, true);
  assert.equal(result.page.offset, 1);
  assert.equal(result.offset, 1);
  assert.equal(result.page.status.state, 'done');
});
