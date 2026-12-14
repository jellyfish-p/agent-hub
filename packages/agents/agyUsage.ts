import { isTokenCount } from './metrics.js';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import type { QuotaWindow, TokenUsage } from '../protocol/jobs.js';
import { parseJSON, type AgentHooks, type Fields } from './runtime.js';

const execute = promisify(execFile);
const groups = new Map([
  ['gemini models', 'Gemini'],
  ['claude and gpt models', 'Claude / GPT'],
]);
const windows = new Map([
  ['weekly', '每周'],
  ['5h', '5 小时'],
]);

export async function readAgyQuota(executable: string, cwd: string): Promise<QuotaWindow[]> {
  function run(args: string[], timeout: number) {
    const task = execute(executable, args, {
      cwd,
      timeout,
      killSignal: 'SIGKILL',
      maxBuffer: 64 * 1024,
    });
    task.child.stdin?.end();
    return task;
  }
  try {
    // Older builds can interpret a positional argument as an interactive prompt.
    const help = await run(['--help'], 3000);
    if (!/^\s*usage\s+/m.test(help.stdout + '\n' + help.stderr)) return [];
    const { stdout } = await run(['usage', '--json'], 15000);
    const { status, command } = parseJSON(stdout);
    const entries = command?.data?.groups;
    if (status !== 'SUCCESS' || command?.name !== 'usage' || !Array.isArray(entries)) return [];

    // Only return known group/window names and numeric measurements. The same
    // payload includes conversation IDs, descriptions and an unrelated usage block.
    const result = new Map<string, QuotaWindow>();
    for (const entry of entries) {
      if (typeof entry?.name !== 'string' || !Array.isArray(entry.buckets)) continue;
      const group = groups.get(entry.name.toLowerCase());
      if (!group) continue;
      for (const bucket of entry.buckets) {
        const window = windows.get(bucket?.window);
        if (!window || bucket.disabled) continue;
        const { remaining_fraction: left, remaining_amount: amount } = bucket;
        const label = group + ' · ' + window;
        const value: QuotaWindow = { label };
        if (Number.isFinite(left) && left >= 0 && left <= 1)
          value.used_percent = Math.round((1 - left) * 10000) / 100;
        else if (Number.isFinite(amount) && amount >= 0) value.remaining = amount;
        else continue;
        const reset = bucket.reset_time;
        if (typeof reset === 'string' && /^\d{4}-\d\d-\d\dT/.test(reset)) {
          const seconds = Math.floor(Date.parse(reset) / 1000);
          if (seconds > 0) value.reset_at = seconds;
        }
        result.set(label, value);
      }
    }
    return [...result.values()];
  } catch {
    // Unauthenticated, unavailable or unsupported. Do not leak raw CLI output.
    return [];
  }
}

const counters = {
  totalTokens: 'total_tokens',
  inputTokens: 'input_tokens',
  outputTokens: 'output_tokens',
  cachedReadTokens: 'cached_tokens',
  thoughtTokens: 'reasoning_tokens',
} as const;

export function agyUsage(hooks: Pick<AgentHooks, 'publish'>) {
  let usage: TokenUsage = {};
  let complete = true;
  return {
    // A live gauge may go down on context compaction.
    context({ used, size }: Fields) {
      if (!isTokenCount(used) || !isTokenCount(size) || !size || used > size) return;
      if (used === usage.context_used && size === usage.context_limit) return;
      usage = { ...usage, context_used: used, context_limit: size };
      hooks.publish({ usage });
    },
    // agy reports counts per prompt, including steers. Its reported total
    // already accounts for cache reads and reasoning.
    prompt(data?: Fields) {
      // If any prompt lacks an authoritative total, retaining the previous
      // total would mark a partially measured task as fully counted.
      const hadTotal = usage.total_tokens !== undefined;
      complete &&= isTokenCount(data?.totalTokens);
      const totals: TokenUsage = {};
      for (const [key, field] of Object.entries(counters)) {
        const n = data?.[key];
        if (!isTokenCount(n)) continue;
        const total = (usage[field] ?? 0) + n;
        if (isTokenCount(total)) totals[field] = total;
        else if (field === 'total_tokens') complete = false;
      }
      if (!Object.keys(totals).length && !hadTotal) return;
      usage = { ...usage, ...totals };
      if (!complete) delete usage.total_tokens;
      hooks.publish({ usage });
    },
  };
}
