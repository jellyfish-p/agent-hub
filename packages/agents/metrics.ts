import type { QuotaWindow, TokenUsage } from '../protocol/jobs.js';

export const isTokenCount = (value: unknown): value is number =>
  typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;

// The runner persists only these fields, never a provider's account payload.
export function tokenSnapshot(raw: TokenUsage): TokenUsage | undefined {
  const usage: TokenUsage = {};
  for (const field of [
    'context_used',
    'context_limit',
    'input_tokens',
    'output_tokens',
    'cached_tokens',
    'reasoning_tokens',
    'total_tokens',
  ] as const) {
    const value = raw[field];
    if (isTokenCount(value) && (field !== 'context_limit' || value > 0)) usage[field] = value;
  }
  return Object.keys(usage).length ? usage : undefined;
}

export function quotaWindows(raw: QuotaWindow[]) {
  const windows = new Map<string, QuotaWindow>();
  for (const item of raw.slice(0, 32)) {
    if (typeof item?.label !== 'string' || !item.label.trim()) continue;
    const { used_percent, remaining, limit, unit, reset_at } = item;
    const window: QuotaWindow = { label: item.label.trim().slice(0, 100) };
    if (
      used_percent != null &&
      Number.isFinite(used_percent) &&
      used_percent >= 0 &&
      used_percent <= 100
    )
      window.used_percent = used_percent;
    if (remaining != null && Number.isFinite(remaining) && remaining >= 0) window.remaining = remaining;
    if (limit != null && Number.isFinite(limit) && limit > 0) window.limit = limit;
    if (typeof unit === 'string' && unit) window.unit = unit.slice(0, 32);
    if (reset_at != null && Number.isFinite(reset_at) && reset_at > 0 && reset_at < 1e11)
      window.reset_at = reset_at;
    if (window.used_percent != null || window.remaining != null || window.reset_at != null)
      windows.set(window.label, window);
  }
  return [...windows.values()];
}
