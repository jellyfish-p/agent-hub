import type { QuotaWindow, TokenUsage } from '../protocol/jobs.js';
import { isTokenCount, tokenSnapshot } from './metrics.js';
import type { AgentHooks, Fields } from './runtime.js';

function count(value: unknown) {
  if (isTokenCount(value)) return value;
}

// A partial sum is not a known total. Reject bad components and overflows.
function sum(...values: (number | undefined)[]) {
  let result = 0;
  for (const value of values) {
    if (value === undefined) return;
    result += value;
  }
  return count(result);
}

type Counters = Omit<TokenUsage, 'context_used' | 'context_limit'>;

function add(previous: Counters | undefined, current: Counters): Counters {
  if (!previous) return current;
  return {
    input_tokens: sum(previous.input_tokens, current.input_tokens),
    output_tokens: sum(previous.output_tokens, current.output_tokens),
    cached_tokens: sum(previous.cached_tokens, current.cached_tokens),
    reasoning_tokens: sum(previous.reasoning_tokens, current.reasoning_tokens),
    total_tokens: sum(previous.total_tokens, current.total_tokens),
  };
}

function geminiStats(stats: Fields): Counters | undefined {
  // stream-json includes a rollup alongside its per-model breakdown.
  if ('total_tokens' in stats || 'input_tokens' in stats || 'output_tokens' in stats) {
    return {
      input_tokens: count(stats.input_tokens),
      output_tokens: count(stats.output_tokens),
      cached_tokens: count(stats.cached),
      total_tokens: count(stats.total_tokens),
    };
  }
  if (!stats.models || typeof stats.models !== 'object' || Array.isArray(stats.models)) return;
  let totals: Counters | undefined;
  for (const model of Object.values<Fields>(stats.models)) {
    const tokens = model?.tokens;
    if (!tokens) continue;
    totals = add(totals, {
      input_tokens: count(tokens.prompt),
      output_tokens: sum(count(tokens.candidates), count(tokens.thoughts ?? 0)),
      cached_tokens: count(tokens.cached),
      reasoning_tokens: count(tokens.thoughts),
      total_tokens: count(tokens.total),
    });
  }
  return totals;
}

function claudeInput(usage: Fields) {
  return sum(
    count(usage.input_tokens),
    count(usage.cache_creation_input_tokens ?? 0),
    count(usage.cache_read_input_tokens ?? 0),
  );
}

const quotaLabels = new Map([
  ['five_hour', '5 小时'],
  ['seven_day', '7 天'],
  ['seven_day_opus', 'Opus · 7 天'],
  ['seven_day_sonnet', 'Sonnet · 7 天'],
  ['overage', '额外用量'],
]);

/** One tracker per task. Only allowlisted numeric data leaves the connector. */
export class AgentUsage {
  private totals?: Counters;
  private context: TokenUsage = {};
  private model?: string;
  private seen = new Set<string>();

  constructor(
    private hooks: AgentHooks,
    private requestedModel?: string,
  ) {}

  private publish(values: TokenUsage) {
    const usage = tokenSnapshot(values);
    if (usage) this.hooks.publish({ usage });
  }

  private accumulate(id: unknown, counters: Counters) {
    if (!Object.values(counters).some((v) => v !== undefined)) return;
    if (typeof id === 'string' && id) {
      if (this.seen.has(id)) return;
      this.seen.add(id);
    }
    this.totals = add(this.totals, counters);
    return true;
  }

  private quota(info: Fields) {
    const used = info.utilization;
    if (typeof used !== 'number' || !Number.isFinite(used) || used < 0 || used > 1) return;
    const label = quotaLabels.get(info.rateLimitType) ?? 'Claude';
    const window: QuotaWindow = { label, used_percent: Math.round(used * 10000) / 100 };
    const reset = count(info.resetsAt);
    if (reset && reset < 1e11) window.reset_at = reset;
    // Each window has its own observation time in storage. Don't refresh
    // unrelated windows with stale data from an earlier event.
    this.hooks.publish({ quota: [window] });
  }

  private claude(record: Fields) {
    if (record.parent_tool_use_id) return;
    if (record.type === 'rate_limit_event' && record.rate_limit_info)
      return this.quota(record.rate_limit_info);
    if (record.type === 'system' && record.subtype === 'init' && typeof record.model === 'string')
      this.model = record.model;
    // Assistant events can repeat the same step and contain placeholder output
    // counts. Only take the latest request's input as the context gauge.
    const message =
      record.type === 'assistant'
        ? record.message
        : record.type === 'stream_event' && record.event?.type === 'message_start'
          ? record.event.message
          : undefined;
    if (message?.usage) {
      if (typeof message.model === 'string' && message.model !== this.model) {
        this.model = message.model;
        this.context = {};
      }
      const used = claudeInput(message.usage);
      if (used === undefined || used === this.context.context_used) return;
      this.context.context_used = used;
    } else if (record.type === 'result') {
      // modelUsage includes earlier, resumed turns. usage is per turn, even
      // when several user instructions ran inside one streaming process.
      const models: Fields = record.modelUsage;
      if (models && typeof models === 'object' && !Array.isArray(models)) {
        const names = Object.keys(models);
        const key = this.model ?? (names.length === 1 ? names[0] : this.requestedModel);
        const limit = key && Object.hasOwn(models, key) && count(models[key]?.contextWindow);
        if (limit) this.context.context_limit = limit;
      }
      const usage = record.usage;
      if (usage) {
        const input = claudeInput(usage);
        const output = count(usage.output_tokens);
        this.accumulate(record.uuid, {
          input_tokens: input,
          output_tokens: output,
          cached_tokens: count(usage.cache_read_input_tokens),
          total_tokens: sum(input, output),
        });
      }
    } else return;
    this.publish({ ...this.totals, ...this.context });
  }

  observe(agent: string, record: Fields) {
    if (agent === 'claude') return this.claude(record);
    if (agent === 'gemini' && record.stats && typeof record.stats === 'object') {
      if (record.type === 'result') this.publish(geminiStats(record.stats) ?? {});
    }
    if (agent === 'opencode' && record.type === 'step_finish') {
      const part = record.part ?? record;
      const tokens = part.tokens;
      if (!tokens) return;
      const input = sum(
        count(tokens.input),
        count(tokens.cache?.read ?? 0),
        count(tokens.cache?.write ?? 0),
      );
      const output = sum(count(tokens.output), count(tokens.reasoning ?? 0));
      const total = count(tokens.total) ?? sum(input, output);
      if (
        this.accumulate(part.id, {
          input_tokens: input,
          output_tokens: output,
          reasoning_tokens: count(tokens.reasoning),
          cached_tokens: count(tokens.cache?.read),
          total_tokens: total,
        })
      )
        this.publish({ ...this.totals, context_used: total });
    }
    if (agent === 'ollama' && record.done === true) {
      const input = count(record.prompt_eval_count);
      const output = count(record.eval_count);
      const total = sum(input, output);
      this.publish({
        input_tokens: input,
        output_tokens: output,
        total_tokens: total,
        context_used: total,
      });
    }
    if (agent === 'codex' && record.type === 'turn.completed' && record.usage) {
      const usage = record.usage;
      const input = count(usage.input_tokens);
      const output = count(usage.output_tokens);
      this.publish({
        input_tokens: input,
        output_tokens: output,
        cached_tokens: count(usage.cached_input_tokens),
        reasoning_tokens: count(usage.reasoning_output_tokens),
        total_tokens: count(usage.total_tokens) ?? sum(input, output),
      });
    }
  }
}
