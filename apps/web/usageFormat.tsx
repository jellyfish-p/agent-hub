import { useEffect, useState } from 'react';
import { Clock, History } from 'lucide-react';
import type { QuotaWindow, TokenUsage } from '../../packages/protocol/jobs.js';
import { cn } from '@/lib/utils';

export function finiteNum(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}

export function useNow(intervalMs = 30_000) {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const id = window.setInterval(() => setNow(Date.now()), intervalMs);
    return () => window.clearInterval(id);
  }, [intervalMs]);
  return now;
}

export function formatExactInt(value: number) {
  return Math.round(value).toLocaleString('zh-CN');
}

export function formatCompactNumber(value: number) {
  const abs = Math.abs(value);
  if (abs === 0) return '0';
  if (abs < 1_000) {
    return Number.isInteger(value) ? String(value) : value.toFixed(1).replace(/\.0$/, '');
  }
  if (abs < 10_000) return (value / 1_000).toFixed(2).replace(/\.?0+$/, '') + 'K';
  if (abs < 1_000_000) return (value / 1_000).toFixed(1).replace(/\.0$/, '') + 'K';
  if (abs < 1_000_000_000) return (value / 1_000_000).toFixed(2).replace(/\.?0+$/, '') + 'M';
  return (value / 1_000_000_000).toFixed(2).replace(/\.?0+$/, '') + 'B';
}

export function formatPercent(value: number) {
  if (value <= 0) return '0%';
  if (value > 0 && value < 0.1) return '<0.1%';
  if (value < 10) return value.toFixed(1).replace(/\.0$/, '') + '%';
  return Math.round(value) + '%';
}

export function formatQuotaAmount(value: number, unit?: string) {
  const trimmed = unit?.trim() ?? '';
  if (trimmed === '%') return formatPercent(value);
  if (trimmed === '$' || trimmed.toUpperCase() === 'USD') {
    const num = Number.isInteger(value) ? String(value) : value.toFixed(2).replace(/0$/, '');
    return trimmed === '$' ? `$${num}` : `${num} USD`;
  }
  const formatted = formatCompactNumber(value);
  return trimmed ? `${formatted} ${trimmed}` : formatted;
}

export function formatDateTime(unixSec: number) {
  const date = new Date(unixSec * 1000);
  if (Number.isNaN(date.getTime())) return '';
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

export function formatShortDateTime(unixSec: number, nowMs: number) {
  const date = new Date(unixSec * 1000);
  if (Number.isNaN(date.getTime())) return '';
  const now = new Date(nowMs);
  const pad = (n: number) => String(n).padStart(2, '0');
  const time = `${pad(date.getHours())}:${pad(date.getMinutes())}`;
  const sameDay =
    date.getFullYear() === now.getFullYear() &&
    date.getMonth() === now.getMonth() &&
    date.getDate() === now.getDate();
  if (sameDay) return `今天 ${time}`;
  const tomorrow = new Date(now);
  tomorrow.setDate(now.getDate() + 1);
  if (
    date.getFullYear() === tomorrow.getFullYear() &&
    date.getMonth() === tomorrow.getMonth() &&
    date.getDate() === tomorrow.getDate()
  ) {
    return `明天 ${time}`;
  }
  return `${date.getMonth() + 1}/${date.getDate()} ${time}`;
}

export function formatResetTime(resetAtSec: number, nowMs: number) {
  const full = formatDateTime(resetAtSec);
  const diffSec = Math.round(resetAtSec - nowMs / 1000);
  if (diffSec <= 0) {
    return { short: '已到重置时间', compact: '可刷新', full, expired: true };
  }
  if (diffSec < 60) {
    return { short: '1 分钟内重置', compact: '<1m 重置', full, expired: false };
  }
  const mins = Math.floor(diffSec / 60);
  if (mins < 60) {
    return { short: `${mins} 分钟后重置`, compact: `${mins}m 后重置`, full, expired: false };
  }
  const hours = Math.floor(mins / 60);
  const remMins = mins % 60;
  if (hours < 24) {
    const label = remMins > 0 ? `${hours} 小时 ${remMins} 分后重置` : `${hours} 小时后重置`;
    const compact = remMins > 0 ? `${hours}h${remMins}m 后重置` : `${hours}h 后重置`;
    return { short: label, compact, full, expired: false };
  }
  const days = Math.floor(hours / 24);
  const remHours = hours % 24;
  const label = remHours > 0 ? `${days} 天 ${remHours} 小时后重置` : `${days} 天后重置`;
  const compact = remHours > 0 ? `${days}d${remHours}h 后重置` : `${days}d 后重置`;
  return { short: label, compact, full, expired: false };
}

export function formatRelativePast(unixSec: number, nowMs: number) {
  const full = formatDateTime(unixSec);
  const diffSec = Math.max(0, Math.round(nowMs / 1000 - unixSec));
  if (diffSec < 60) return { short: '刚刚', full };
  const mins = Math.floor(diffSec / 60);
  if (mins < 60) return { short: `${mins} 分钟前`, full };
  const hours = Math.floor(mins / 60);
  if (hours < 24) return { short: `${hours} 小时前`, full };
  const days = Math.floor(hours / 24);
  if (days < 7) return { short: `${days} 天前`, full };
  return { short: formatShortDateTime(unixSec, nowMs), full };
}

export function formatLocalDayLabel(day: string) {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(day);
  if (!match) return { short: day, full: day, isToday: false };
  const year = Number(match[1]);
  const month = Number(match[2]);
  const date = Number(match[3]);
  const parsed = new Date(year, month - 1, date);
  const today = new Date();
  const isToday =
    parsed.getFullYear() === today.getFullYear() &&
    parsed.getMonth() === today.getMonth() &&
    parsed.getDate() === today.getDate();
  const weekdays = ['周日', '周一', '周二', '周三', '周四', '周五', '周六'];
  const wd = weekdays[parsed.getDay()] ?? '';
  return {
    short: `${month}/${date}`,
    full: isToday ? `${day}（今天 · ${wd}）` : `${day}（${wd}）`,
    isToday,
  };
}

export type QuotaTone = 'healthy' | 'warn' | 'critical' | 'neutral';

export type AnalyzedQuotaWindow = {
  tone: QuotaTone;
  hasData: boolean;
  /** 0..100 fill for remaining bar, undefined if ratio cannot be computed honestly */
  remainingBarPct?: number;
  usedPct?: number;
  remainingPct?: number;
  primaryText: string;
  secondaryText?: string;
};

export function analyzeQuotaWindow(win: QuotaWindow): AnalyzedQuotaWindow {
  const rawUsedPct = finiteNum(win.used_percent);
  const remaining = finiteNum(win.remaining);
  const limit = finiteNum(win.limit);
  const positiveLimit = limit !== undefined && limit > 0;

  let usedPct: number | undefined;
  let remainingPct: number | undefined;

  if (rawUsedPct !== undefined) {
    usedPct = Math.max(0, rawUsedPct);
    remainingPct = Math.max(0, Math.min(100, 100 - usedPct));
  } else if (remaining !== undefined && positiveLimit) {
    const remRatio = Math.max(0, Math.min(1, remaining / limit));
    remainingPct = remRatio * 100;
    usedPct = Math.max(0, 100 - remainingPct);
  }

  let tone: QuotaTone = 'neutral';
  if (remaining !== undefined && remaining <= 0) {
    tone = 'critical';
  } else if (usedPct !== undefined) {
    if (usedPct >= 90) tone = 'critical';
    else if (usedPct >= 70) tone = 'warn';
    else tone = 'healthy';
  } else if (remaining !== undefined) {
    tone = 'healthy';
  }

  if (remaining !== undefined && limit !== undefined) {
    const unit = win.unit?.trim();
    const remText = formatQuotaAmount(remaining, unit);
    const limText =
      unit === '%' || unit === '$' || unit?.toUpperCase() === 'USD'
        ? formatQuotaAmount(limit, unit)
        : formatCompactNumber(limit);
    return {
      tone,
      hasData: true,
      remainingBarPct: remainingPct !== undefined ? Math.max(0, Math.min(100, remainingPct)) : undefined,
      usedPct,
      remainingPct,
      primaryText: `剩余 ${remText} / ${limText}`,
      secondaryText: usedPct !== undefined ? `已用 ${formatPercent(usedPct)}` : undefined,
    };
  }

  if (remaining !== undefined && limit === undefined) {
    return {
      tone,
      hasData: true,
      remainingBarPct: remainingPct !== undefined ? Math.max(0, Math.min(100, remainingPct)) : undefined,
      usedPct,
      remainingPct,
      primaryText: `剩余 ${formatQuotaAmount(remaining, win.unit)}`,
      secondaryText: usedPct !== undefined ? `已用 ${formatPercent(usedPct)}` : '上限未提供',
    };
  }

  if (rawUsedPct !== undefined) {
    return {
      tone,
      hasData: true,
      remainingBarPct: remainingPct !== undefined ? Math.max(0, Math.min(100, remainingPct)) : undefined,
      usedPct,
      remainingPct,
      primaryText: `剩余 ${formatPercent(remainingPct ?? 0)}`,
      secondaryText:
        limit !== undefined
          ? `已用 ${formatPercent(usedPct ?? 0)} · 上限 ${formatQuotaAmount(limit, win.unit)}`
          : `已用 ${formatPercent(usedPct ?? 0)}`,
    };
  }

  if (limit !== undefined) {
    return {
      tone: 'neutral',
      hasData: true,
      primaryText: `上限 ${formatQuotaAmount(limit, win.unit)}`,
      secondaryText: '剩余量未提供',
    };
  }

  return {
    tone: 'neutral',
    hasData: false,
    primaryText: '数值不可用',
  };
}

export type AnalyzedTokenUsage = {
  hasAny: boolean;
  contextUsed?: number;
  contextLimit?: number;
  contextPct?: number;
  contextBarPct?: number;
  contextRemaining?: number;
  contextTone: QuotaTone;
  hasContext: boolean;
  inputTokens?: number;
  outputTokens?: number;
  cachedTokens?: number;
  reasoningTokens?: number;
  totalTokens?: number;
  hasCumulative: boolean;
};

export function analyzeTokenUsage(usage?: TokenUsage): AnalyzedTokenUsage {
  const contextUsed = finiteNum(usage?.context_used);
  const contextLimit = finiteNum(usage?.context_limit);
  const inputTokens = finiteNum(usage?.input_tokens);
  const outputTokens = finiteNum(usage?.output_tokens);
  const cachedTokens = finiteNum(usage?.cached_tokens);
  const reasoningTokens = finiteNum(usage?.reasoning_tokens);
  const totalTokens = finiteNum(usage?.total_tokens);

  const hasContext = contextUsed !== undefined || contextLimit !== undefined;
  const hasCumulative =
    totalTokens !== undefined ||
    inputTokens !== undefined ||
    outputTokens !== undefined ||
    cachedTokens !== undefined ||
    reasoningTokens !== undefined;

  let contextPct: number | undefined;
  let contextBarPct: number | undefined;
  let contextRemaining: number | undefined;
  let contextTone: QuotaTone = 'neutral';

  if (contextUsed !== undefined && contextLimit !== undefined && contextLimit > 0) {
    contextPct = (contextUsed / contextLimit) * 100;
    contextBarPct = Math.max(0, Math.min(100, contextPct));
    contextRemaining = Math.max(0, contextLimit - contextUsed);
    if (contextPct >= 85) contextTone = 'critical';
    else if (contextPct >= 65) contextTone = 'warn';
    else contextTone = 'healthy';
  } else if (contextUsed !== undefined) {
    contextTone = 'neutral';
  }

  return {
    hasAny: hasContext || hasCumulative,
    contextUsed,
    contextLimit,
    contextPct,
    contextBarPct,
    contextRemaining,
    contextTone,
    hasContext,
    inputTokens,
    outputTokens,
    cachedTokens,
    reasoningTokens,
    totalTokens,
    hasCumulative,
  };
}

export function QuotaWindowRow({
  window: win,
  nowMs,
  compact = false,
}: {
  window: QuotaWindow;
  nowMs: number;
  compact?: boolean;
}) {
  const info = analyzeQuotaWindow(win);
  const resetAt = finiteNum(win.reset_at);
  const reset = resetAt !== undefined ? formatResetTime(resetAt, nowMs) : undefined;
  const barColor =
    info.tone === 'critical'
      ? 'bg-destructive'
      : info.tone === 'warn'
        ? 'bg-amber-500'
        : info.tone === 'healthy'
          ? 'bg-emerald-600'
          : 'bg-muted-foreground/40';
  const textColor =
    info.tone === 'critical'
      ? 'text-destructive'
      : info.tone === 'warn'
        ? 'text-amber-800'
        : info.tone === 'healthy'
          ? 'text-accent-foreground'
          : 'text-muted-foreground';

  return (
    <div
      className={cn(
        'flex min-w-0 flex-col gap-1',
        compact ? 'py-1' : 'rounded-xl border border-border/70 bg-background/80 px-2.5 py-2',
      )}
    >
      <div className="flex min-w-0 flex-wrap items-baseline justify-between gap-x-2 gap-y-0.5 text-xs">
        <span className="truncate font-medium text-foreground">{win.label || '额度窗口'}</span>
        <span className={cn('shrink-0 font-semibold tabular-nums', textColor)}>{info.primaryText}</span>
      </div>
      {info.remainingBarPct !== undefined && (
        <div
          className="h-1.5 w-full overflow-hidden rounded-full bg-muted"
          role="progressbar"
          aria-label={`${win.label || '额度'}剩余比例`}
          aria-valuenow={Math.round(info.remainingBarPct)}
          aria-valuemin={0}
          aria-valuemax={100}
        >
          <div
            className={cn('h-full rounded-full transition-[width] duration-300', barColor)}
            style={{ width: `${info.remainingBarPct}%` }}
          />
        </div>
      )}
      <div className="flex min-w-0 flex-wrap items-center justify-between gap-x-2 gap-y-0.5 text-[11px] text-muted-foreground">
        <span className="truncate tabular-nums">
          {info.secondaryText ?? (info.hasData ? '' : '该窗口暂未上报数值')}
        </span>
        {reset ? (
          <span
            className={cn(
              'inline-flex shrink-0 items-center gap-1 tabular-nums',
              reset.expired && 'text-amber-800',
            )}
            title={`重置时间：${reset.full}`}
          >
            <Clock className="size-3 shrink-0 opacity-75" aria-hidden="true" />
            {compact ? reset.compact : reset.short}
          </span>
        ) : (
          <span className="shrink-0 text-muted-foreground/75">重置时间未提供</span>
        )}
      </div>
    </div>
  );
}

export function StaleTag({ updatedAt, nowMs }: { updatedAt?: number; nowMs: number }) {
  const ts = finiteNum(updatedAt);
  const past = ts !== undefined ? formatRelativePast(ts, nowMs) : undefined;
  return (
    <span
      title={past ? `上次记录于 ${past.full}` : '当前展示的是上次记录的缓存额度'}
      className="inline-flex shrink-0 items-center gap-1 rounded-full border border-amber-600/25 bg-amber-500/12 px-1.5 py-0.5 text-[10px] font-medium text-amber-800"
    >
      <History className="size-2.5 shrink-0" aria-hidden="true" />
      上次记录{past ? ` · ${past.short}` : ''}
    </span>
  );
}
