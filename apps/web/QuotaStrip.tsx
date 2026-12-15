import { useState } from 'react';
import { ChevronDown, Clock, Gauge, RefreshCw } from 'lucide-react';
import { toast } from 'sonner';
import { Button } from '@/components/ui/button';
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover';
import { cn } from '@/lib/utils';
import { useFleet } from './fleet';
import { HarnessIcon } from './HarnessSelect';
import { harnessName } from './harnesses';
import { message } from './types';
import {
  StaleTag,
  analyzeQuotaWindow,
  finiteNum,
  formatRelativePast,
  formatResetTime,
  formatShortDateTime,
  useNow,
} from './usageFormat';

type QuotaWindow = Parameters<typeof analyzeQuotaWindow>[0];

function QuotaDetailRow({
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
  const resetAtLabel = resetAt !== undefined ? formatShortDateTime(resetAt, nowMs) : '';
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
        <span className="min-w-0 break-words font-medium text-foreground">
          {win.label || '额度窗口'}
        </span>
        <span className={cn('shrink-0 whitespace-nowrap font-semibold tabular-nums', textColor)}>
          {info.primaryText}
        </span>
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
        <span className="min-w-0 break-words tabular-nums">
          {info.secondaryText ?? (info.hasData ? '' : '该窗口暂未上报数值')}
        </span>
        {reset ? (
          <span
            className={cn(
              'inline-flex min-w-0 flex-wrap items-center gap-x-1 gap-y-0.5 tabular-nums',
              reset.expired && 'font-medium text-amber-800',
            )}
            title={`重置时间：${reset.full}`}
          >
            <Clock className="size-3 shrink-0 opacity-75" aria-hidden="true" />
            <span>{compact ? reset.compact : reset.short}</span>
            {resetAtLabel && (
              <span className="text-[10px] text-muted-foreground/80">({resetAtLabel})</span>
            )}
          </span>
        ) : (
          <span className="shrink-0 text-muted-foreground/75">重置时间未提供</span>
        )}
      </div>
    </div>
  );
}

type Props = {
  deviceName: string;
  deviceLabel: string;
  agent: string;
  online: boolean;
  /** Visual hint when displaying quota for an @-direct target device. */
  direct?: boolean;
  /** Compact styling for QuickDraft dialog. */
  compact?: boolean;
  /** Single-row summary bar for conversation continuation views. */
  condensed?: boolean;
  className?: string;
};

export function QuotaStrip({
  deviceName,
  deviceLabel,
  agent,
  online,
  direct = false,
  compact = false,
  condensed = false,
  className,
}: Props) {
  const fleet = useFleet();
  const [refreshing, setRefreshing] = useState(false);
  const nowMs = useNow(30_000);

  if (!deviceName) return null;

  const deviceQuotas = fleet.quotas(deviceName);
  const harnessQuota = agent ? deviceQuotas?.[agent] : undefined;
  const windows = harnessQuota?.windows ?? [];
  const hasWindows = windows.length > 0;
  const agentTitle = agent ? harnessName(agent) : '未选代理';
  const updatedAt = finiteNum(harnessQuota?.updated_at);
  const updatedPast = updatedAt !== undefined ? formatRelativePast(updatedAt, nowMs) : undefined;

  const otherAgentIds = deviceQuotas
    ? Object.keys(deviceQuotas).filter(
        (id) => id !== agent && (deviceQuotas[id]?.windows.length ?? 0) > 0,
      )
    : [];

  async function handleRefresh() {
    if (refreshing || !fleet.connected || !online) return;
    setRefreshing(true);
    try {
      await fleet.refreshUsage(deviceName);
    } catch (error) {
      toast.error(message(error));
    } finally {
      setRefreshing(false);
    }
  }

  let unavailableText = '';
  if (!hasWindows) {
    if (!agent) unavailableText = '未选择代理，额度不可用';
    else if (!online) unavailableText = '设备离线，额度不可用';
    else if (deviceQuotas === undefined) unavailableText = '额度数据加载中或不可用';
    else unavailableText = '当前代理未提供额度';
  }

  const gridClass =
    windows.length <= 1
      ? 'grid-cols-1'
      : windows.length === 4
        ? compact
          ? 'grid-cols-1 sm:grid-cols-2'
          : 'grid-cols-1 min-[430px]:grid-cols-2 xl:grid-cols-4'
        : windows.length === 2
          ? compact
            ? 'grid-cols-1 sm:grid-cols-2'
            : 'grid-cols-[repeat(auto-fit,minmax(min(100%,10.75rem),1fr))]'
          : 'grid-cols-[repeat(auto-fit,minmax(min(100%,10.75rem),1fr))]';

  const actions = (
    <div className={cn('flex shrink-0 items-center gap-0.5', !condensed && 'self-start')}>
      <Popover>
        <PopoverTrigger asChild>
          <Button
            type="button"
            variant="ghost"
            size="xs"
            className="h-6 gap-0.5 rounded-full px-1.5 text-[11px] text-muted-foreground hover:text-foreground"
            aria-label={`查看 ${deviceLabel} ${agentTitle} 额度详情`}
          >
            详情
            <ChevronDown className="size-3" aria-hidden="true" />
          </Button>
        </PopoverTrigger>
        <PopoverContent
          align="end"
          side="top"
          sideOffset={8}
          collisionPadding={12}
          avoidCollisions
          style={{
            maxHeight:
              'min(32rem, var(--radix-popover-content-available-height, calc(100dvh - 24px)), calc(100dvh - 24px))',
          }}
          className="flex max-h-[calc(100dvh-24px)] w-[min(22rem,calc(100vw-24px))] max-w-[calc(100vw-24px)] flex-col overflow-hidden rounded-2xl border border-border/90 bg-popover p-0 shadow-lg"
        >
          <div className="flex shrink-0 items-start justify-between gap-2 border-b border-border/70 px-3.5 py-2.5">
            <div className="min-w-0">
              <div className="flex items-center gap-1.5 text-xs font-semibold text-foreground">
                {agent && <HarnessIcon agent={agent} className="size-4 shrink-0" />}
                <span className="min-w-0 break-words">{agentTitle} 实际额度</span>
              </div>
              <p className="mt-0.5 break-words text-[11px] text-muted-foreground">
                {deviceLabel}
                {deviceLabel !== deviceName && ` (${deviceName})`}
                {!online && ' · 离线'}
              </p>
            </div>
            <Button
              type="button"
              size="xs"
              variant="outline"
              disabled={!fleet.connected || !online || refreshing}
              onClick={() => void handleRefresh()}
              className="h-7 shrink-0 px-2 text-[11px]"
            >
              <RefreshCw
                className={cn('size-3', refreshing && 'motion-safe:animate-spin')}
                aria-hidden="true"
              />
              刷新
            </Button>
          </div>

          <div className="min-h-0 flex-1 space-y-3 overflow-y-auto overscroll-contain p-3.5">
            {hasWindows ? (
              <div className="space-y-2">
                {harnessQuota?.stale && (
                  <div className="flex flex-wrap items-center justify-between gap-x-2 gap-y-0.5 rounded-lg border border-amber-600/25 bg-amber-500/10 px-2.5 py-1.5 text-[11px] text-amber-900">
                    <span>显示的是上次记录，可能已过期</span>
                    {updatedPast && <span className="shrink-0 tabular-nums">{updatedPast.short}</span>}
                  </div>
                )}
                {windows.map((win, index) => (
                  <QuotaDetailRow key={`${win.label}-${index}`} window={win} nowMs={nowMs} />
                ))}
                {updatedPast && !harnessQuota?.stale && (
                  <p
                    className="text-right text-[11px] text-muted-foreground tabular-nums"
                    title={`更新于 ${updatedPast.full}`}
                  >
                    更新于 {updatedPast.short}
                  </p>
                )}
              </div>
            ) : (
              <div className="rounded-xl border border-dashed border-border bg-muted/35 px-3 py-4 text-center text-xs text-muted-foreground">
                {unavailableText}
              </div>
            )}

            {otherAgentIds.length > 0 && (
              <div className="space-y-2 border-t border-border/75 pt-2.5">
                <p className="text-[11px] font-medium text-muted-foreground">该设备其他代理额度</p>
                <div className="space-y-2.5">
                  {otherAgentIds.map((id) => {
                    const q = deviceQuotas?.[id];
                    if (!q || !q.windows.length) return null;
                    return (
                      <div key={id} className="space-y-1">
                        <div className="flex flex-wrap items-center gap-1.5 text-[11px] font-medium text-foreground">
                          <HarnessIcon agent={id} className="size-3.5 shrink-0" />
                          <span>{harnessName(id)}</span>
                          {q.stale && <StaleTag updatedAt={q.updated_at} nowMs={nowMs} />}
                        </div>
                        {q.windows.map((win, idx) => (
                          <QuotaDetailRow
                            key={`${id}-${win.label}-${idx}`}
                            window={win}
                            nowMs={nowMs}
                            compact
                          />
                        ))}
                      </div>
                    );
                  })}
                </div>
              </div>
            )}
          </div>
        </PopoverContent>
      </Popover>

      <Button
        type="button"
        variant="ghost"
        size="icon-xs"
        disabled={!fleet.connected || !online || refreshing}
        aria-label={`刷新 ${deviceLabel} 额度`}
        title={online ? `刷新 ${deviceLabel} 额度` : '设备离线，无法刷新'}
        onClick={() => void handleRefresh()}
        className="size-6 rounded-full text-muted-foreground hover:text-foreground"
      >
        <RefreshCw
          className={cn('size-3', refreshing && 'motion-safe:animate-spin')}
          aria-hidden="true"
        />
      </Button>
    </div>
  );

  if (condensed) {
    return (
      <div
        data-quota-device={deviceName}
        data-quota-agent={agent || undefined}
        className={cn(
          'flex min-w-0 items-center justify-between gap-1.5 rounded-xl border border-border/80 bg-sidebar/55 px-2.5 py-1 text-xs',
          direct && 'border-primary/25 bg-secondary/45',
          className,
        )}
      >
        <div className="flex min-w-0 flex-1 items-center gap-1.5 overflow-hidden">
          {agent ? (
            <HarnessIcon agent={agent} className="size-3.5 shrink-0" />
          ) : (
            <Gauge className="size-3.5 shrink-0 text-muted-foreground" aria-hidden="true" />
          )}
          <span
            className="min-w-0 truncate leading-4 font-medium text-foreground"
            title={
              direct ? `直达 · ${deviceLabel} · ${agentTitle}` : `${agentTitle} 额度 · ${deviceLabel}`
            }
          >
            {direct ? `直达 · ${deviceLabel} · ${agentTitle}` : `${agentTitle} 额度`}
          </span>
          {hasWindows ? (
            <div className="flex min-w-0 items-center gap-1 overflow-x-auto [scrollbar-width:none] [&::-webkit-scrollbar]:hidden">
              {windows.map((win, index) => {
                const info = analyzeQuotaWindow(win);
                const resetAt = finiteNum(win.reset_at);
                const reset = resetAt !== undefined ? formatResetTime(resetAt, nowMs) : undefined;
                const valueTone =
                  info.tone === 'critical'
                    ? 'text-destructive'
                    : info.tone === 'warn'
                      ? 'text-amber-800'
                      : info.tone === 'healthy'
                        ? 'text-accent-foreground'
                        : 'text-muted-foreground';
                const shortPct =
                  info.remainingBarPct !== undefined
                    ? `${Math.round(info.remainingBarPct)}%`
                    : info.primaryText;
                return (
                  <span
                    key={`${win.label}-${index}`}
                    title={[
                      win.label,
                      info.primaryText,
                      info.secondaryText,
                      reset ? `重置：${reset.full}` : '重置时间未提供',
                    ]
                      .filter(Boolean)
                      .join(' · ')}
                    className="inline-flex shrink-0 items-center gap-1 rounded-full border border-border/70 bg-background/90 px-1.5 py-0.5 text-[11px] leading-3.5 tabular-nums sm:px-2"
                  >
                    <span className="hidden text-muted-foreground sm:inline">{win.label || '窗口'}</span>
                    <span className={cn('font-semibold', valueTone)}>
                      <span className="sm:hidden">{shortPct}</span>
                      <span className="hidden sm:inline">{info.primaryText}</span>
                    </span>
                  </span>
                );
              })}
              {harnessQuota?.stale && <StaleTag updatedAt={harnessQuota.updated_at} nowMs={nowMs} />}
            </div>
          ) : (
            <span className="min-w-0 truncate text-[11px] text-muted-foreground">{unavailableText}</span>
          )}
        </div>
        {actions}
      </div>
    );
  }

  return (
    <div
      data-quota-device={deviceName}
      data-quota-agent={agent || undefined}
      className={cn(
        'flex min-w-0 flex-col gap-1.5 rounded-2xl border border-border/80 bg-sidebar/55 px-3 py-2 text-xs',
        compact && 'rounded-xl px-2.5 py-1.5',
        direct && 'border-primary/25 bg-secondary/45',
        className,
      )}
    >
      {/* Top row: Device + Harness label on left, Detail & Refresh actions on right */}
      <div className="flex min-w-0 items-center justify-between gap-2">
        <div className="flex min-w-0 flex-1 flex-wrap items-center gap-x-1.5 gap-y-1">
          <div className="flex min-w-0 items-center gap-1.5">
            {agent ? (
              <HarnessIcon agent={agent} className="size-3.5 shrink-0" />
            ) : (
              <Gauge className="size-3.5 shrink-0 text-muted-foreground" aria-hidden="true" />
            )}
            <span
              className="min-w-0 break-words leading-4 font-medium text-foreground"
              title={
                direct ? `直达 · ${deviceLabel} · ${agentTitle}` : `${agentTitle} 额度 · ${deviceLabel}`
              }
            >
              {direct ? `直达 · ${deviceLabel} · ${agentTitle}` : `${agentTitle} 额度`}
            </span>
            {!direct && !compact && (
              <span className="hidden truncate text-[11px] text-muted-foreground sm:inline">
                · {deviceLabel}
              </span>
            )}
          </div>
          {hasWindows && harnessQuota?.stale && (
            <StaleTag updatedAt={harnessQuota.updated_at} nowMs={nowMs} />
          )}
        </div>

        {/* Right: Detail popover & Refresh action */}
        {actions}
      </div>

      {/* Bottom row: Quota window tiles or explicit unavailable state */}
      {hasWindows ? (
        <div className={cn('grid min-w-0 gap-1.5', gridClass)}>
          {windows.map((win, index) => {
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
            const valueTone =
              info.tone === 'critical'
                ? 'text-destructive'
                : info.tone === 'warn'
                  ? 'text-amber-800'
                  : info.tone === 'healthy'
                    ? 'text-accent-foreground'
                    : 'text-muted-foreground';

            return (
              <div
                key={`${win.label}-${index}`}
                className="flex min-w-0 flex-col justify-center gap-1 rounded-xl border border-border/75 bg-background/90 px-2 py-1.5 text-[11px]"
                title={[
                  win.label,
                  info.primaryText,
                  info.secondaryText,
                  reset ? `重置：${reset.full}` : '重置时间未提供',
                ]
                  .filter(Boolean)
                  .join(' · ')}
              >
                <div className="flex min-w-0 flex-wrap items-baseline justify-between gap-x-2 gap-y-0.5 leading-4">
                  <span className="min-w-0 break-words font-medium text-foreground/85">
                    {win.label || '窗口'}
                  </span>
                  <span
                    className={cn('shrink-0 whitespace-nowrap font-semibold tabular-nums', valueTone)}
                  >
                    {info.primaryText}
                  </span>
                </div>
                {(info.remainingBarPct !== undefined || reset) && (
                  <div className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-0.5">
                    {info.remainingBarPct !== undefined && (
                      <span
                        aria-hidden="true"
                        className="h-1.5 min-w-8 flex-1 overflow-hidden rounded-full bg-muted"
                      >
                        <span
                          className={cn(
                            'block h-full rounded-full transition-[width] duration-300',
                            barColor,
                          )}
                          style={{ width: `${info.remainingBarPct}%` }}
                        />
                      </span>
                    )}
                    {reset && (
                      <span
                        className={cn(
                          'inline-flex max-w-full shrink-0 items-center gap-0.5 whitespace-nowrap text-[10px] leading-3.5 text-muted-foreground tabular-nums',
                          info.remainingBarPct === undefined && 'ml-auto',
                          reset.expired && 'font-medium text-amber-800',
                        )}
                      >
                        <Clock className="size-2.5 shrink-0 opacity-75" aria-hidden="true" />
                        <span>{reset.compact}</span>
                      </span>
                    )}
                  </div>
                )}
              </div>
            );
          })}
        </div>
      ) : (
        <p className="min-w-0 break-words text-[11px] leading-4 text-muted-foreground">
          {unavailableText}
        </p>
      )}
    </div>
  );
}
