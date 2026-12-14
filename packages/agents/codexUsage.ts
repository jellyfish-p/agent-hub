import { createHash } from 'node:crypto';
import { isTokenCount } from './metrics.js';
import type { QuotaWindow, TokenUsage } from '../protocol/jobs.js';
import type { Fields } from './runtime.js';

const counters = {
  inputTokens: 'input_tokens',
  outputTokens: 'output_tokens',
  cachedInputTokens: 'cached_tokens',
  reasoningOutputTokens: 'reasoning_tokens',
  totalTokens: 'total_tokens',
} as const;

export class CodexUsage {
  private baseline: TokenUsage = {};
  private latest: TokenUsage = {};

  constructor(private resumed: boolean) {}

  // Some servers replay a snapshot for the last historical turn after resume.
  // Keep that as a baseline only, never publish it as usage by the new task.
  restore(snapshot?: Fields) {
    for (const [field, key] of Object.entries(counters)) {
      const value = snapshot?.total?.[field];
      if (isTokenCount(value)) this.baseline[key] = value;
    }
  }

  update(snapshot?: Fields) {
    if (!snapshot) return;
    const { last, total, modelContextWindow } = snapshot;
    if (!isTokenCount(last?.totalTokens) && !isTokenCount(total?.totalTokens)) return;
    const next = { ...this.latest };
    if (isTokenCount(last?.totalTokens)) next.context_used = last.totalTokens;
    if (isTokenCount(modelContextWindow) && modelContextWindow > 0)
      next.context_limit = modelContextWindow;
    for (const [field, key] of Object.entries(counters)) {
      const value = total?.[field];
      if (!isTokenCount(value)) continue;
      // With excludeTurns the replay may be absent. In this case the first
      // model call in this turn supplies the delta, not the whole thread.
      if (this.resumed && this.baseline[key] === undefined) {
        if (!isTokenCount(last?.[field])) continue;
        this.baseline[key] = Math.max(0, value - last[field]);
      }
      const delta = value - (this.baseline[key] ?? 0);
      if (delta >= (next[key] ?? 0)) next[key] = delta;
    }
    // A rate-limit event can replay the same counters.
    if (!(Object.keys(next) as (keyof TokenUsage)[]).some((key) => next[key] !== this.latest[key]))
      return;
    this.latest = next;
    return next;
  }
}

function duration(minutes: unknown, fallback: string) {
  if (!isTokenCount(minutes) || !minutes) return fallback;
  if (minutes % 1440 === 0) return minutes / 1440 + ' 天';
  if (minutes % 60 === 0) return minutes / 60 + ' 小时';
  return minutes + ' 分钟';
}

function decimal(value: unknown) {
  if (typeof value === 'string' && /^\d{1,15}(?:\.\d{1,15})?$/.test(value)) return Number(value);
}

function reset(value: unknown) {
  return isTokenCount(value) && value > 0 && value < 1e11 ? { reset_at: value } : {};
}

function bucketPrefix(id: unknown) {
  if (id === 'codex') return '';
  if (typeof id === 'string' && /^(?:codex|gpt)[-_.][a-z0-9_.-]{1,40}$/i.test(id)) return id + ' · ';
  const key = createHash('sha256').update(String(id)).digest('hex').slice(0, 6);
  return '额外额度 ' + key + ' · ';
}

// Explicitly select metering fields. Responses can also contain account IDs,
// plan details, marketing copy and identifiers for redeemable reset credits.
export function codexQuota(data: Fields): QuotaWindow[] {
  const windows: QuotaWindow[] = [];
  const buckets = data.rateLimitsByLimitId;
  const entries: [string, Fields][] =
    buckets && typeof buckets === 'object' && !Array.isArray(buckets) ? Object.entries(buckets) : [];
  const primary = data.rateLimits?.limitId ?? 'codex';
  if (data.rateLimits && !entries.some(([id]) => id === primary))
    entries.unshift([primary, data.rateLimits]);
  for (const [id, bucket] of entries) {
    if (!bucket || typeof bucket !== 'object') continue;
    const prefix = bucketPrefix(id);
    for (const [field, fallback] of [
      ['primary', '主额度'],
      ['secondary', '次额度'],
    ]) {
      const window = bucket[field];
      const used = window?.usedPercent;
      if (!Number.isFinite(used) || used < 0 || used > 100) continue;
      windows.push({
        label: prefix + duration(window.windowDurationMins, fallback),
        used_percent: used,
        ...reset(window.resetsAt),
      });
    }
    const { credits, individualLimit } = bucket;
    const balance = decimal(credits?.balance);
    if (credits?.hasCredits === true && credits.unlimited === false && balance !== undefined)
      windows.push({ label: prefix + '积分余额', remaining: balance, unit: 'credit' });
    const limit = decimal(individualLimit?.limit);
    const used = decimal(individualLimit?.used);
    if (
      limit !== undefined &&
      used !== undefined &&
      ['credit', 'usd'].includes(individualLimit.unit ?? 'credit')
    )
      windows.push({
        label: prefix + '个人限额',
        remaining: Math.max(0, limit - used),
        limit,
        unit: individualLimit.unit ?? 'credit',
        ...reset(individualLimit.resetsAt),
      });
  }
  return windows;
}
