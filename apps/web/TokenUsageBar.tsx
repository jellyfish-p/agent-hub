import { ChevronDown, Coins, Gauge } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover';
import { Separator } from '@/components/ui/separator';
import { cn } from '@/lib/utils';
import { live, type Job } from './types';
import { analyzeTokenUsage, formatCompactNumber, formatExactInt, formatPercent } from './usageFormat';

function DetailRow({ label, value, hint }: { label: string; value?: number; hint?: string }) {
  const present = value !== undefined;
  return (
    <div className="flex min-w-0 flex-wrap items-baseline justify-between gap-x-3 gap-y-0.5 py-1 text-xs">
      <span className="min-w-0 break-words text-muted-foreground">
        {label}
        {hint && <span className="ml-1 text-[10px] text-muted-foreground/75">{hint}</span>}
      </span>
      <span
        className={cn(
          'shrink-0 font-mono tabular-nums',
          present ? 'font-medium text-foreground' : 'text-muted-foreground/75',
        )}
      >
        {present ? formatExactInt(value) : '未上报'}
      </span>
    </div>
  );
}

export function TokenUsageBar({ job }: { job: Job }) {
  // Show for agent tasks or any task that actually carries usage telemetry.
  if (job.kind !== 'agent' && !job.usage) return null;

  const data = analyzeTokenUsage(job.usage);
  const running = live(job);

  const ringColor =
    data.contextTone === 'critical'
      ? 'bg-destructive'
      : data.contextTone === 'warn'
        ? 'bg-amber-500'
        : data.contextTone === 'healthy'
          ? 'bg-emerald-600'
          : 'bg-muted-foreground/40';

  const ratioToneClass =
    data.contextTone === 'critical'
      ? 'text-destructive'
      : data.contextTone === 'warn'
        ? 'text-amber-800'
        : data.contextTone === 'healthy'
          ? 'text-accent-foreground'
          : 'text-muted-foreground';

  const contextSummary =
    data.contextUsed !== undefined && data.contextLimit !== undefined
      ? `${formatCompactNumber(data.contextUsed)} / ${formatCompactNumber(data.contextLimit)}`
      : data.contextUsed !== undefined
        ? `已用 ${formatCompactNumber(data.contextUsed)} · 上限未提供`
        : data.contextLimit !== undefined
          ? `已用未提供 · 上限 ${formatCompactNumber(data.contextLimit)}`
          : running
            ? '等待上报'
            : '不可用';

  const cumulativeSummary =
    data.totalTokens !== undefined
      ? formatCompactNumber(data.totalTokens)
      : data.inputTokens !== undefined || data.outputTokens !== undefined
        ? `${data.inputTokens !== undefined ? `入 ${formatCompactNumber(data.inputTokens)}` : '入 未上报'} / ${data.outputTokens !== undefined ? `出 ${formatCompactNumber(data.outputTokens)}` : '出 未上报'}`
        : running
          ? '等待上报'
          : '不可用';

  return (
    <div
      id="jobUsage"
      aria-label="任务上下文与 Token 用量"
      className="flex min-w-0 flex-wrap items-center gap-x-3 gap-y-1.5 rounded-xl border border-border/80 bg-sidebar/45 px-3 py-2 text-xs"
    >
      {/* Current context gauge */}
      <div className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1">
        <span className="inline-flex shrink-0 items-center gap-1 font-medium text-foreground">
          <Gauge className="size-3.5 shrink-0 text-accent-foreground" aria-hidden="true" />
          当前上下文
        </span>
        {data.contextBarPct !== undefined && (
          <div
            className="h-1.5 w-14 shrink-0 overflow-hidden rounded-full bg-muted sm:w-20"
            role="progressbar"
            aria-label="当前上下文占用比例"
            aria-valuenow={Math.round(data.contextBarPct)}
            aria-valuemin={0}
            aria-valuemax={100}
          >
            <div
              className={cn('h-full rounded-full transition-[width] duration-300', ringColor)}
              style={{ width: `${data.contextBarPct}%` }}
            />
          </div>
        )}
        <span
          className={cn(
            'min-w-0 break-words font-mono tabular-nums',
            data.hasContext ? 'text-foreground' : 'text-muted-foreground',
          )}
        >
          {contextSummary}
        </span>
        {data.contextPct !== undefined && (
          <span
            className={cn(
              'shrink-0 rounded-full bg-background/90 px-1.5 py-0.5 font-mono text-[11px] font-semibold ring-1 ring-border/70 tabular-nums',
              ratioToneClass,
            )}
          >
            {formatPercent(data.contextPct)}
          </span>
        )}
      </div>

      <span aria-hidden="true" className="hidden h-3.5 w-px shrink-0 bg-border sm:inline-block" />

      {/* Cumulative task tokens */}
      <div className="flex min-w-0 flex-wrap items-center gap-x-1.5 gap-y-0.5">
        <span className="inline-flex shrink-0 items-center gap-1 text-muted-foreground">
          <Coins className="size-3.5 shrink-0 opacity-80" aria-hidden="true" />
          本次任务累计
        </span>
        <span
          className={cn(
            'min-w-0 break-words font-mono font-medium tabular-nums',
            data.hasCumulative ? 'text-foreground' : 'text-muted-foreground',
          )}
        >
          {cumulativeSummary}
        </span>
      </div>

      {/* Interactive token breakdown popover */}
      <Popover>
        <PopoverTrigger asChild>
          <Button
            type="button"
            variant="ghost"
            size="xs"
            className="ml-auto h-6 shrink-0 gap-1 rounded-full px-2 text-[11px] font-medium text-accent-foreground hover:bg-secondary/80 hover:text-accent-foreground"
            aria-label="查看当前上下文与本次任务 Token 明细"
          >
            Token 明细
            <ChevronDown className="size-3" aria-hidden="true" />
          </Button>
        </PopoverTrigger>
        <PopoverContent
          align="end"
          side="bottom"
          sideOffset={6}
          collisionPadding={12}
          avoidCollisions
          style={{
            maxHeight:
              'min(32rem, var(--radix-popover-content-available-height, calc(100dvh - 24px)), calc(100dvh - 24px))',
          }}
          className="flex max-h-[calc(100dvh-24px)] w-[min(22rem,calc(100vw-24px))] max-w-[calc(100vw-24px)] flex-col overflow-hidden rounded-2xl border border-border/90 bg-popover p-0 shadow-lg"
        >
          <div className="min-h-0 flex-1 space-y-3 overflow-y-auto overscroll-contain p-3.5">
            {/* Section 1: Current Context Window */}
            <div className="space-y-1.5">
              <div className="flex items-center justify-between gap-2">
                <div className="flex items-center gap-1.5 text-xs font-semibold text-foreground">
                  <Gauge className="size-3.5 text-accent-foreground" aria-hidden="true" />
                  当前上下文窗口
                </div>
                {data.contextPct !== undefined ? (
                  <span className={cn('font-mono text-xs font-semibold tabular-nums', ratioToneClass)}>
                    已占 {formatPercent(data.contextPct)}
                  </span>
                ) : (
                  <span className="text-[11px] text-muted-foreground">比例不可用</span>
                )}
              </div>
              <p className="text-[11px] leading-4 text-muted-foreground">
                当前会话窗口实时占用，不代表本次任务历史累计消耗。
              </p>
              {data.contextBarPct !== undefined && (
                <div className="h-2 w-full overflow-hidden rounded-full bg-muted">
                  <div
                    className={cn('h-full rounded-full transition-[width] duration-300', ringColor)}
                    style={{ width: `${data.contextBarPct}%` }}
                  />
                </div>
              )}
              <div className="rounded-xl border border-border/70 bg-muted/35 px-2.5 py-1.5">
                <DetailRow label="当前已用" value={data.contextUsed} />
                <DetailRow label="窗口上限" value={data.contextLimit} />
                {data.contextRemaining !== undefined && (
                  <DetailRow label="预计剩余" value={data.contextRemaining} />
                )}
              </div>
            </div>

            <Separator />

            {/* Section 2: Cumulative Task Tokens */}
            <div className="space-y-1.5">
              <div className="flex items-center gap-1.5 text-xs font-semibold text-foreground">
                <Coins className="size-3.5 text-accent-foreground" aria-hidden="true" />
                本次任务累计用量
              </div>
              <p className="text-[11px] leading-4 text-muted-foreground">
                仅统计当前任务累计消耗的 Token，未上报项不会假设为 0。
              </p>
              <div className="rounded-xl border border-border/70 bg-muted/35 px-2.5 py-1.5">
                <DetailRow label="累计总量" hint="total" value={data.totalTokens} />
                <DetailRow label="输入 Token" hint="input" value={data.inputTokens} />
                <DetailRow label="输出 Token" hint="output" value={data.outputTokens} />
                <DetailRow label="缓存命中" hint="cached" value={data.cachedTokens} />
                <DetailRow label="思考推理" hint="reasoning" value={data.reasoningTokens} />
              </div>
            </div>
          </div>
        </PopoverContent>
      </Popover>
    </div>
  );
}
