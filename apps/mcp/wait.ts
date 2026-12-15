import { active, type JobPage } from '../../packages/protocol/jobs.js';
import { errorText } from '../../packages/storage/common.js';

export type Reference = { device: string; id: string; offset?: number };
type Read = (
  job: Reference,
  params: { id: string; offset: number; version?: string; wait_ms?: number },
) => Promise<JobPage>;

// One independently paced long poll per job. No Promise.all barrier in front
// of a manual approval, no cancellation of jobs when we stop waiting.
export async function waitMany(
  jobs: Reference[],
  mode: 'any' | 'all',
  seconds: number,
  read: Read,
  signal: AbortSignal,
) {
  const deadline = Date.now() + Math.min(120, Math.max(0, seconds)) * 1000;
  const results = jobs.map(
    ({ device, id, offset = 0 }) =>
      ({ device, id, offset }) as Reference & { page?: JobPage; error?: string },
  );
  let stopped = false,
    remaining = jobs.length;
  return new Promise<typeof results>((resolve, reject) => {
    signal.throwIfAborted();
    const timer = setTimeout(
      () => {
        for (const row of results)
          if (!row.page && !row.error) row.error = 'Wait timed out, status unknown';
        finish();
      },
      seconds === 0 ? 12000 : Math.max(0, deadline - Date.now()),
    );
    function finish() {
      clearTimeout(timer);
      stopped = true;
      signal.removeEventListener('abort', abort);
      resolve(results);
    }
    function abort() {
      clearTimeout(timer);
      stopped = true;
      reject(signal.reason);
    }
    signal.addEventListener('abort', abort, { once: true });
    async function watch(index: number) {
      const row = results[index];
      let version: string | undefined;
      let cursor = row.offset ?? 0;
      try {
        while (!stopped) {
          const page = await read(jobs[index], {
            id: row.id,
            offset: cursor,
            ...(version && { version, wait_ms: Math.max(0, Math.min(12000, deadline - Date.now())) }),
          });
          if (stopped) return;
          // Keep the first readable page for the requested offset while
          // continuing to advance the watch cursor and refresh status.
          const first = row.page;
          row.page = first?.output
            ? {
                ...page,
                output: first.output,
                offset: first.offset,
                truncated: first.truncated,
                more: first.more || page.offset > first.offset,
              }
            : page;
          cursor = page.offset;
          row.offset = row.page.offset;
          if (page.status.approval_id) return finish();
          if (seconds === 0) break;
          if (Date.now() >= deadline) return finish();
          if (!active(page.status.state)) break;
          version = page.status.version;
        }
      } catch (error) {
        if (!stopped) row.error = errorText(error);
      }
      if (
        !stopped &&
        (--remaining === 0 || (mode === 'any' && row.page && !active(row.page.status.state)))
      )
        finish();
    }
    for (const i of jobs.keys()) void watch(i);
    if (!jobs.length) finish();
  });
}
