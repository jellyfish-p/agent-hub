import { useMemo, useState } from 'react';
import {
  Activity,
  ArrowUpRight,
  BarChart3,
  Bot,
  Clock,
  FilePenLine,
  FolderGit2,
  History,
  Laptop,
  LogOut,
  RefreshCw,
  ShieldAlert,
  SquareTerminal,
  UserRound,
  Zap,
} from 'lucide-react';
import { toast } from 'sonner';
import type { FleetStatus, HarnessQuota, UsageDay } from '../../packages/protocol/jobs.js';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card';
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip';
import { cn } from '@/lib/utils';
import { canWebApproveJob, formatExpiryRemaining } from './control';
import { FileApprovalDialog } from './FileApprovalDialog';
import {
  collectPendingFileApprovals,
  fileApprovalActionLabel,
  fileApprovalsForDevice,
  type FileApproval,
} from './fileApprovals';
import { useFleet } from './fleet';
import { HarnessIcon } from './HarnessSelect';
import { harnessName } from './harnesses';
import { ModelLabel } from './ModelLabel';
import { labels, live, message, settingsText, type Catalog, type Device, type Job } from './types';
import {
  QuotaWindowRow,
  StaleTag,
  analyzeTokenUsage,
  finiteNum,
  formatCompactNumber,
  formatExactInt,
  formatLocalDayLabel,
  formatPercent,
  formatRelativePast,
  useNow,
} from './usageFormat';

const shortcutHint =
  typeof navigator !== 'undefined' &&
  /Mac|iPhone|iPad|iPod/i.test(navigator.platform || navigator.userAgent)
    ? '⌘K'
    : 'Ctrl+K';

type Props = {
  connected: boolean;
  refreshDevices: () => void;
  logout: () => void;
};

type DeviceJobItem = {
  device: Device;
  job: Job;
  mineApproval: boolean;
};

type DayDeviceBreakdown = {
  deviceName: string;
  deviceLabel: string;
  tasks: number;
  measured: number;
  totalTokens?: number;
};

type AggregatedDay = {
  day: string;
  tasks: number;
  measured: number;
  totalTokens?: number;
  byDevice: DayDeviceBreakdown[];
};

function deviceLabel(device: Device) {
  return device.alias || device.name;
}

function buildLocalLast7Days(nowMs: number) {
  const days: string[] = [];
  const base = new Date(nowMs);
  base.setHours(0, 0, 0, 0);
  const pad = (n: number) => String(n).padStart(2, '0');
  for (let offset = 6; offset >= 0; offset--) {
    const d = new Date(base);
    d.setDate(base.getDate() - offset);
    days.push(`${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`);
  }
  return days;
}

export function Overview({ connected, refreshDevices, logout }: Props) {
  const fleet = useFleet();
  const nowMs = useNow(30_000);
  const [refreshingAll, setRefreshingAll] = useState(false);
  const [refreshingDevice, setRefreshingDevice] = useState<string | null>(null);
  const [deviceFilter, setDeviceFilter] = useState<'all' | 'online' | 'offline'>('all');
  const [usageScope, setUsageScope] = useState<string>('all');
  const [selectedDayKey, setSelectedDayKey] = useState<string>('');

  const {
    devices,
    remote,
    catalog,
    status,
    usage,
    quotas,
    choose,
    openPanel,
    refreshUsage,
    openFileApproval,
  } = fleet;
  const accountName = remote.cfg.name;

  const sortedDevices = useMemo(
    () =>
      [...devices].sort(
        (a, b) => Number(b.online) - Number(a.online) || deviceLabel(a).localeCompare(deviceLabel(b)),
      ),
    [devices],
  );

  const onlineCount = useMemo(
    () => sortedDevices.filter((device) => device.online).length,
    [sortedDevices],
  );
  const offlineCount = sortedDevices.length - onlineCount;

  const filteredDevices = useMemo(() => {
    if (deviceFilter === 'online') return sortedDevices.filter((d) => d.online);
    if (deviceFilter === 'offline') return sortedDevices.filter((d) => !d.online);
    return sortedDevices;
  }, [sortedDevices, deviceFilter]);

  // Running tasks & approvals across all online devices
  const { runningJobs, myApprovals } = useMemo(() => {
    const running: DeviceJobItem[] = [];
    const approvals: DeviceJobItem[] = [];
    for (const device of sortedDevices) {
      if (!device.online) continue;
      const st = status(device.name);
      for (const job of st?.jobs ?? []) {
        if (!live(job) && !job.approval_id) continue;
        const mineApproval = canWebApproveJob(job, accountName);
        const entry: DeviceJobItem = { device, job, mineApproval };
        running.push(entry);
        if (mineApproval) approvals.push(entry);
      }
    }
    running.sort(
      (a, b) =>
        Number(b.mineApproval) - Number(a.mineApproval) ||
        Number(!!b.job.approval_id) - Number(!!a.job.approval_id) ||
        b.job.started - a.job.started,
    );
    approvals.sort((a, b) => b.job.started - a.job.started);
    return { runningJobs: running, myApprovals: approvals };
  }, [sortedDevices, status, accountName]);

  const pendingFileApprovals = useMemo(
    () => collectPendingFileApprovals(sortedDevices, status, nowMs),
    [sortedDevices, status, nowMs],
  );
  const totalPendingApprovals = myApprovals.length + pendingFileApprovals.length;

  // Validated usage scope (reset to 'all' if device disappears)
  const activeScope =
    usageScope === 'all' || sortedDevices.some((d) => d.name === usageScope) ? usageScope : 'all';

  // Aggregate 7-day token usage trend across selected scope
  const { trendDays, trendTotalTokens, trendTasks, trendMeasured, hasUsageData } = useMemo(() => {
    const scopeDevices =
      activeScope === 'all'
        ? sortedDevices
        : sortedDevices.filter((device) => device.name === activeScope);

    const byDay = new Map<string, AggregatedDay>();
    let anySummaryLoaded = false;

    for (const device of scopeDevices) {
      const summary = usage(device.name);
      if (!summary) continue;
      anySummaryLoaded = true;
      for (const entry of summary.days ?? []) {
        const existing = byDay.get(entry.day) ?? {
          day: entry.day,
          tasks: 0,
          measured: 0,
          totalTokens: undefined,
          byDevice: [],
        };
        const entryTokens = finiteNum(entry.total_tokens);
        const entryTasks = finiteNum(entry.tasks) ?? 0;
        const entryMeasured = finiteNum(entry.measured) ?? 0;
        existing.tasks += entryTasks;
        existing.measured += entryMeasured;
        if (entryTokens !== undefined) {
          existing.totalTokens = (existing.totalTokens ?? 0) + entryTokens;
        }
        if (entryTasks > 0 || entryTokens !== undefined) {
          existing.byDevice.push({
            deviceName: device.name,
            deviceLabel: deviceLabel(device),
            tasks: entryTasks,
            measured: entryMeasured,
            totalTokens: entryTokens,
          });
        }
        byDay.set(entry.day, existing);
      }
    }

    let orderedDays: AggregatedDay[];
    if (byDay.size > 0) {
      orderedDays = [...byDay.values()].sort((a, b) => a.day.localeCompare(b.day)).slice(-7);
    } else {
      orderedDays = buildLocalLast7Days(nowMs).map((day) => ({
        day,
        tasks: 0,
        measured: 0,
        totalTokens: undefined,
        byDevice: [],
      }));
    }

    let totalTokens: number | undefined;
    let totalTasks = 0;
    let totalMeasured = 0;
    for (const day of orderedDays) {
      totalTasks += day.tasks;
      totalMeasured += day.measured;
      if (day.totalTokens !== undefined) {
        totalTokens = (totalTokens ?? 0) + day.totalTokens;
      }
    }

    return {
      trendDays: orderedDays,
      trendTotalTokens: totalTokens,
      trendTasks: totalTasks,
      trendMeasured: totalMeasured,
      hasUsageData: anySummaryLoaded && byDay.size > 0,
    };
  }, [sortedDevices, activeScope, usage, nowMs]);

  // Global 7-day KPI (always across all devices)
  const globalSevenDay = useMemo(() => {
    const byDay = new Map<string, UsageDay[]>();
    let loaded = false;
    for (const device of sortedDevices) {
      const summary = usage(device.name);
      if (!summary) continue;
      loaded = true;
      for (const entry of summary.days ?? []) {
        const list = byDay.get(entry.day) ?? [];
        list.push(entry);
        byDay.set(entry.day, list);
      }
    }
    const keys = [...byDay.keys()].sort().slice(-7);
    let tokens: number | undefined;
    let tasks = 0;
    let measured = 0;
    for (const key of keys) {
      for (const entry of byDay.get(key) ?? []) {
        tasks += finiteNum(entry.tasks) ?? 0;
        measured += finiteNum(entry.measured) ?? 0;
        const entryTokens = finiteNum(entry.total_tokens);
        if (entryTokens !== undefined) {
          tokens = (tokens ?? 0) + entryTokens;
        }
      }
    }
    return { loaded, tokens, tasks, measured };
  }, [sortedDevices, usage]);

  // Recent tasks across selected scope
  const recentTasks = useMemo(() => {
    const scopeDevices =
      activeScope === 'all'
        ? sortedDevices
        : sortedDevices.filter((device) => device.name === activeScope);
    const seen = new Set<string>();
    const items: Array<{ device: Device; job: Job }> = [];
    for (const device of scopeDevices) {
      const summary = usage(device.name);
      for (const job of summary?.recent ?? []) {
        const key = `${device.name}:${job.id}`;
        if (seen.has(key)) continue;
        seen.add(key);
        items.push({ device, job });
      }
    }
    items.sort((a, b) => b.job.started - a.job.started);
    return items;
  }, [sortedDevices, activeScope, usage]);

  // Default selected day in chart: latest day with data, or the last day
  const activeDay = useMemo(() => {
    const explicit = trendDays.find((d) => d.day === selectedDayKey);
    if (explicit) return explicit;
    for (let i = trendDays.length - 1; i >= 0; i--) {
      if (trendDays[i].totalTokens !== undefined || trendDays[i].tasks > 0) return trendDays[i];
    }
    return trendDays[trendDays.length - 1];
  }, [trendDays, selectedDayKey]);

  const maxDayTokens = useMemo(() => {
    let max = 0;
    for (const d of trendDays) {
      if (d.totalTokens !== undefined && d.totalTokens > max) max = d.totalTokens;
    }
    return max;
  }, [trendDays]);

  async function handleRefreshAll() {
    if (refreshingAll) return;
    setRefreshingAll(true);
    refreshDevices();
    try {
      await refreshUsage();
    } catch (error) {
      toast.error(message(error));
    } finally {
      setRefreshingAll(false);
    }
  }

  async function handleRefreshDevice(deviceName: string) {
    if (refreshingDevice || !connected) return;
    setRefreshingDevice(deviceName);
    try {
      await refreshUsage(deviceName);
    } catch (error) {
      toast.error(message(error));
    } finally {
      setRefreshingDevice(null);
    }
  }

  return (
    <main id="overview" className="min-h-dvh bg-muted/65 text-foreground">
      {/* Sticky Top Header */}
      <header className="sticky top-0 z-30 border-b border-border/80 bg-background/88 backdrop-blur-md">
        <div className="mx-auto flex max-w-[84rem] items-center gap-2 px-3 py-2.5 sm:gap-3 sm:px-6 sm:py-3">
          <div className="flex min-w-0 items-center gap-2.5">
            <img className="size-7 shrink-0" src="/icon.svg" alt="" />
            <div className="flex min-w-0 items-center gap-2">
              <span className="truncate text-base font-semibold tracking-tight sm:text-lg">
                Agent Hub
              </span>
              <span className="hidden rounded-full bg-secondary px-2 py-0.5 text-[11px] font-medium text-accent-foreground sm:inline-flex">
                总览
              </span>
            </div>
          </div>

          <Badge
            variant="secondary"
            role="status"
            className={cn(
              'h-6 shrink-0 gap-1.5 rounded-full border border-border/80 bg-muted/75 px-2.5 text-xs font-medium text-muted-foreground tabular-nums',
              connected && onlineCount > 0 && 'border-emerald-600/20 bg-emerald-500/10 text-emerald-800',
            )}
          >
            <span
              aria-hidden="true"
              className={cn(
                'size-1.5 rounded-full bg-muted-foreground',
                connected && onlineCount > 0 && 'bg-emerald-600',
              )}
            />
            {!connected ? '已断开' : `${onlineCount}/${devices.length} 在线`}
          </Badge>

          <div className="ml-auto flex shrink-0 items-center gap-1.5 sm:gap-2">
            <span
              className="hidden max-w-44 items-center gap-1.5 rounded-full bg-muted/70 px-2.5 py-1 text-xs text-muted-foreground md:inline-flex"
              title={accountName}
            >
              <UserRound className="size-3.5 shrink-0" aria-hidden="true" />
              <span className="truncate">{accountName}</span>
            </span>

            <Button
              type="button"
              variant="outline"
              size="sm"
              aria-label="打开快捷面板"
              className="h-8 gap-1.5 rounded-xl bg-background px-2.5 text-xs max-[420px]:size-8 max-[420px]:px-0"
              onClick={() => openPanel({ kind: 'palette' })}
            >
              <Zap className="size-3.5 text-accent-foreground" aria-hidden="true" />
              <span className="max-[420px]:sr-only">快捷面板</span>
              <kbd className="hidden rounded border border-border/80 bg-muted/70 px-1 py-0.5 font-sans text-[10px] font-medium text-muted-foreground sm:inline">
                {shortcutHint}
              </kbd>
            </Button>

            <Button
              type="button"
              variant="outline"
              size="sm"
              disabled={refreshingAll}
              aria-label="刷新全部设备与用量"
              className="h-8 gap-1.5 rounded-xl bg-background px-2.5 text-xs max-[480px]:size-8 max-[480px]:px-0"
              onClick={() => void handleRefreshAll()}
            >
              <RefreshCw
                className={cn('size-3.5', refreshingAll && 'motion-safe:animate-spin')}
                aria-hidden="true"
              />
              <span className="max-[480px]:sr-only">刷新</span>
            </Button>

            <Button
              type="button"
              variant="ghost"
              size="sm"
              aria-label="退出登录"
              className="h-8 gap-1.5 rounded-xl px-2.5 text-xs text-muted-foreground hover:text-foreground max-[560px]:size-8 max-[560px]:px-0"
              onClick={logout}
            >
              <LogOut className="size-3.5" aria-hidden="true" />
              <span className="max-[560px]:sr-only">退出</span>
            </Button>
          </div>
        </div>
      </header>

      {/* Main Content Container */}
      <div className="mx-auto flex max-w-[84rem] flex-col gap-5 px-3 py-4 pb-[max(2rem,env(safe-area-inset-bottom))] sm:px-6 sm:py-6">
        {/* Priority Banner: Pending Approvals for Current User */}
        {totalPendingApprovals > 0 && (
          <section
            aria-label="待你审批的任务与文件操作"
            className="rounded-2xl border border-amber-600/30 bg-amber-50/85 p-3.5 shadow-xs sm:p-4"
          >
            <div className="mb-2.5 flex flex-wrap items-center justify-between gap-2">
              <div className="flex items-center gap-2">
                <span className="flex size-7 shrink-0 items-center justify-center rounded-xl bg-amber-500/20 text-amber-900">
                  <ShieldAlert className="size-4" aria-hidden="true" />
                </span>
                <div>
                  <h2 className="text-sm font-semibold text-amber-950">
                    待你审批 · {totalPendingApprovals} 项
                  </h2>
                  <p className="text-xs text-amber-900/80">
                    {myApprovals.length > 0 && pendingFileApprovals.length > 0
                      ? '以下任务与跨设备文件操作正在等待你的授权确认，点击直接核验并决定。'
                      : pendingFileApprovals.length > 0
                        ? '以下跨设备文件写入/编辑正在等待你的授权确认，点击直接核验完整内容并决定。'
                        : '以下任务正在等待你的授权确认，点击直接进入审批面板。'}
                  </p>
                </div>
              </div>
            </div>
            <div className="grid grid-cols-1 gap-2 md:grid-cols-2">
              {myApprovals.map(({ device, job }) => {
                const started = formatRelativePast(job.started, nowMs);
                return (
                  <button
                    key={`${device.name}:${job.id}`}
                    type="button"
                    onClick={() => choose(device.name, job)}
                    className="group flex min-w-0 items-center gap-3 rounded-xl border border-amber-600/25 bg-background/95 px-3 py-2.5 text-left shadow-2xs transition-all outline-none hover:border-amber-600/50 hover:bg-background focus-visible:ring-2 focus-visible:ring-ring"
                  >
                    <div className="min-w-0 flex-1">
                      <div className="flex min-w-0 items-center gap-1.5">
                        <span className="truncate text-sm font-semibold text-foreground">
                          {job.title}
                        </span>
                      </div>
                      <div className="mt-1 flex min-w-0 flex-wrap items-center gap-x-2 gap-y-0.5 text-xs text-muted-foreground">
                        <span className="inline-flex items-center gap-1 font-medium text-foreground/85">
                          <Laptop className="size-3 shrink-0" aria-hidden="true" />
                          {deviceLabel(device)}
                        </span>
                        {job.agent && (
                          <span className="inline-flex items-center gap-1">
                            <HarnessIcon agent={job.agent} className="size-3.5" />
                            {harnessName(job.agent)}
                          </span>
                        )}
                        <span className="tabular-nums" title={started.full}>
                          {started.short}
                        </span>
                      </div>
                    </div>
                    <span className="inline-flex h-8 shrink-0 items-center gap-1 rounded-lg bg-amber-600 px-2.5 text-xs font-medium text-white transition-colors group-hover:bg-amber-700">
                      去审批
                      <ArrowUpRight className="size-3.5" aria-hidden="true" />
                    </span>
                  </button>
                );
              })}
              {pendingFileApprovals.map(({ device, approval }) => {
                const remaining = formatExpiryRemaining(approval.expires_at, nowMs);
                return (
                  <button
                    key={`file:${device.name}:${approval.id}`}
                    type="button"
                    data-file-approval-entry={approval.id}
                    data-file-approval-target={device.name}
                    onClick={() => openFileApproval?.(device.name, approval)}
                    className="group flex min-w-0 items-center gap-3 rounded-xl border border-amber-600/25 bg-background/95 px-3 py-2.5 text-left shadow-2xs transition-all outline-none hover:border-amber-600/50 hover:bg-background focus-visible:ring-2 focus-visible:ring-ring"
                  >
                    <div className="min-w-0 flex-1">
                      <div className="flex min-w-0 items-center gap-1.5">
                        <FilePenLine className="size-3.5 shrink-0 text-amber-800" aria-hidden="true" />
                        <span className="truncate text-sm font-semibold text-foreground">
                          {fileApprovalActionLabel(approval.action)}
                        </span>
                        <Badge
                          variant="secondary"
                          className="h-4 shrink-0 border border-amber-600/25 bg-amber-500/15 px-1.5 text-[10px] text-amber-900"
                        >
                          文件审批
                        </Badge>
                      </div>
                      <div className="mt-1 flex min-w-0 flex-wrap items-center gap-x-2 gap-y-0.5 text-xs text-muted-foreground">
                        <span className="inline-flex items-center gap-1 font-medium text-foreground/85">
                          <Laptop className="size-3 shrink-0" aria-hidden="true" />
                          {deviceLabel(device)}
                        </span>
                        <code className="font-mono text-[11px]">{approval.action}</code>
                        {remaining && <span className="tabular-nums">{remaining}</span>}
                      </div>
                    </div>
                    <span className="inline-flex h-8 shrink-0 items-center gap-1 rounded-lg bg-amber-600 px-2.5 text-xs font-medium text-white transition-colors group-hover:bg-amber-700">
                      去审批
                      <ArrowUpRight className="size-3.5" aria-hidden="true" />
                    </span>
                  </button>
                );
              })}
            </div>
          </section>
        )}

        {/* KPI Summary Row */}
        <section
          aria-label="关键指标概览"
          className="grid grid-cols-2 gap-2.5 sm:gap-3.5 lg:grid-cols-4"
        >
          <KpiTile
            label="在线设备"
            value={`${onlineCount}/${devices.length}`}
            sub={
              !connected
                ? '连接已断开'
                : devices.length === 0
                  ? '暂无已配对设备'
                  : offlineCount > 0
                    ? `${offlineCount} 台离线`
                    : '全部在线就绪'
            }
            accent={connected && onlineCount > 0 ? 'emerald' : 'neutral'}
          />
          <KpiTile
            label="运行中任务"
            value={String(runningJobs.length)}
            sub={
              runningJobs.length > 0
                ? `分布在 ${new Set(runningJobs.map((r) => r.device.name)).size} 台设备`
                : '当前全部空闲'
            }
            accent={runningJobs.length > 0 ? 'emerald' : 'neutral'}
          />
          <KpiTile
            label="待本人审批"
            value={String(totalPendingApprovals)}
            sub={
              totalPendingApprovals === 0
                ? '暂无待审批项'
                : pendingFileApprovals.length > 0 && myApprovals.length > 0
                  ? `${myApprovals.length} 项任务 · ${pendingFileApprovals.length} 项文件操作`
                  : pendingFileApprovals.length > 0
                    ? `${pendingFileApprovals.length} 项文件写入/编辑待确认`
                    : '需要你的确认'
            }
            accent={totalPendingApprovals > 0 ? 'amber' : 'neutral'}
          />
          <KpiTile
            label="近 7 天已上报用量"
            value={
              globalSevenDay.tokens !== undefined
                ? formatCompactNumber(globalSevenDay.tokens)
                : globalSevenDay.tasks > 0
                  ? '未上报'
                  : '暂无数据'
            }
            valueTitle={
              globalSevenDay.tokens !== undefined
                ? `${formatExactInt(globalSevenDay.tokens)} tokens`
                : undefined
            }
            sub={
              !globalSevenDay.loaded
                ? '等待在线设备上报'
                : globalSevenDay.tasks > 0
                  ? `已计量 ${globalSevenDay.measured}/${globalSevenDay.tasks} 个任务`
                  : '近 7 天无任务记录'
            }
            accent={globalSevenDay.tokens !== undefined ? 'primary' : 'neutral'}
          />
        </section>

        {/* Section 1: Devices & Harness Quotas Matrix */}
        <section aria-label="全部设备与实际额度" className="space-y-3">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex items-center gap-2">
              <h2 className="text-base font-semibold tracking-tight text-foreground">
                设备与 Harness 额度
              </h2>
              <span className="text-xs text-muted-foreground tabular-nums">
                共 {sortedDevices.length} 台
              </span>
            </div>
            <div className="flex flex-wrap items-center gap-1.5">
              <div
                role="group"
                aria-label="按在线状态筛选设备"
                className="inline-flex items-center rounded-xl border border-border/80 bg-background p-0.5 text-xs"
              >
                {(
                  [
                    ['all', `全部 ${sortedDevices.length}`],
                    ['online', `在线 ${onlineCount}`],
                    ['offline', `离线 ${offlineCount}`],
                  ] as const
                ).map(([key, label]) => (
                  <button
                    key={key}
                    type="button"
                    aria-pressed={deviceFilter === key}
                    onClick={() => setDeviceFilter(key)}
                    className={cn(
                      'rounded-lg px-2.5 py-1 text-xs font-medium transition-colors outline-none focus-visible:ring-2 focus-visible:ring-ring tabular-nums',
                      deviceFilter === key
                        ? 'bg-primary text-primary-foreground shadow-2xs'
                        : 'text-muted-foreground hover:text-foreground',
                    )}
                  >
                    {label}
                  </button>
                ))}
              </div>
            </div>
          </div>

          {!sortedDevices.length ? (
            <Card className="rounded-2xl border-dashed py-10 text-center">
              <CardContent className="space-y-1.5">
                <p className="text-sm font-medium text-foreground">
                  {connected ? '还没有已配对的设备' : '正在连接中继服务…'}
                </p>
                <p className="text-xs text-muted-foreground">
                  在目标电脑启动并配对 Agent Hub 客户端后，设备与额度会自动出现在这里。
                </p>
              </CardContent>
            </Card>
          ) : !filteredDevices.length ? (
            <Card className="rounded-2xl py-8 text-center">
              <CardContent className="text-sm text-muted-foreground">当前筛选条件下没有设备</CardContent>
            </Card>
          ) : (
            <div className="grid grid-cols-1 gap-3.5 lg:grid-cols-2">
              {filteredDevices.map((device) => (
                <DeviceOverviewCard
                  key={device.name}
                  device={device}
                  accountName={accountName}
                  connected={connected}
                  catalog={catalog(device.name)}
                  status={status(device.name)}
                  quotas={quotas(device.name)}
                  nowMs={nowMs}
                  refreshing={refreshingDevice === device.name || refreshingAll}
                  onOpenDevice={() => choose(device.name)}
                  onOpenJob={(job) => choose(device.name, job)}
                  onOpenFileApproval={(approval) => openFileApproval?.(device.name, approval)}
                  onRefresh={() => void handleRefreshDevice(device.name)}
                />
              ))}
            </div>
          )}
        </section>

        {/* Section 2: 7-Day Token Usage Trend + Running Tasks */}
        <div className="grid grid-cols-1 gap-4 xl:grid-cols-12">
          {/* 7-Day Token Trend */}
          <Card className="rounded-2xl border border-border/80 bg-background py-0 shadow-2xs ring-0 xl:col-span-7">
            <CardHeader className="gap-2.5 border-b border-border/70 px-4 py-3.5 sm:px-5">
              <div className="flex flex-wrap items-start justify-between gap-2">
                <div className="min-w-0">
                  <CardTitle className="flex items-center gap-2 text-sm font-semibold sm:text-base">
                    <BarChart3 className="size-4 shrink-0 text-accent-foreground" aria-hidden="true" />
                    最近 7 天实际 Token 用量
                  </CardTitle>
                  <p className="mt-0.5 text-xs text-muted-foreground tabular-nums">
                    {trendTotalTokens !== undefined ? (
                      <>
                        合计{' '}
                        <span className="font-mono font-semibold text-foreground">
                          {formatExactInt(trendTotalTokens)}
                        </span>{' '}
                        tokens · 已计量 {trendMeasured}/{trendTasks} 个任务
                      </>
                    ) : trendTasks > 0 ? (
                      <>共 {trendTasks} 个任务，暂未上报 Token 数值</>
                    ) : hasUsageData ? (
                      <>最近 7 天暂无任务用量记录</>
                    ) : (
                      <>等待设备返回最近 7 天用量统计</>
                    )}
                  </p>
                </div>
              </div>

              {/* Device scope filter pills */}
              {sortedDevices.length > 1 && (
                <div
                  role="group"
                  aria-label="筛选用量统计设备"
                  className="flex items-center gap-1 overflow-x-auto pb-0.5 [scrollbar-width:none] [&::-webkit-scrollbar]:hidden"
                >
                  <button
                    type="button"
                    aria-pressed={activeScope === 'all'}
                    onClick={() => setUsageScope('all')}
                    className={cn(
                      'shrink-0 rounded-full border px-2.5 py-0.5 text-[11px] font-medium transition-colors outline-none focus-visible:ring-2 focus-visible:ring-ring',
                      activeScope === 'all'
                        ? 'border-primary bg-primary text-primary-foreground'
                        : 'border-border bg-muted/50 text-muted-foreground hover:text-foreground',
                    )}
                  >
                    全部设备
                  </button>
                  {sortedDevices.map((device) => (
                    <button
                      key={device.name}
                      type="button"
                      aria-pressed={activeScope === device.name}
                      onClick={() => setUsageScope(device.name)}
                      className={cn(
                        'inline-flex shrink-0 items-center gap-1 rounded-full border px-2.5 py-0.5 text-[11px] font-medium transition-colors outline-none focus-visible:ring-2 focus-visible:ring-ring',
                        activeScope === device.name
                          ? 'border-primary bg-primary text-primary-foreground'
                          : 'border-border bg-muted/50 text-muted-foreground hover:text-foreground',
                      )}
                    >
                      <span
                        aria-hidden="true"
                        className={cn(
                          'size-1.5 rounded-full',
                          device.online ? 'bg-emerald-500' : 'bg-muted-foreground/50',
                        )}
                      />
                      <span className="max-w-28 truncate">{deviceLabel(device)}</span>
                    </button>
                  ))}
                </div>
              )}
            </CardHeader>

            <CardContent className="space-y-3.5 px-4 py-4 sm:px-5">
              {/* Interactive Bar Chart */}
              <div className="relative">
                {/* Horizontal grid guide */}
                <div
                  aria-hidden="true"
                  className="pointer-events-none absolute inset-x-0 top-6 bottom-11 flex flex-col justify-between"
                >
                  <div className="flex items-center gap-2">
                    <span className="w-10 shrink-0 text-right font-mono text-[10px] text-muted-foreground/80 tabular-nums">
                      {maxDayTokens > 0 ? formatCompactNumber(maxDayTokens) : ''}
                    </span>
                    <span className="h-px flex-1 bg-border/60" />
                  </div>
                  <div className="flex items-center gap-2">
                    <span className="w-10 shrink-0 text-right font-mono text-[10px] text-muted-foreground/70 tabular-nums">
                      {maxDayTokens > 0 ? formatCompactNumber(maxDayTokens / 2) : ''}
                    </span>
                    <span className="h-px flex-1 border-t border-dashed border-border/60" />
                  </div>
                  <div className="flex items-center gap-2">
                    <span className="w-10 shrink-0 text-right font-mono text-[10px] text-muted-foreground/70 tabular-nums">
                      0
                    </span>
                    <span className="h-px flex-1 bg-border" />
                  </div>
                </div>

                {/* 7 Day Columns */}
                <div
                  role="listbox"
                  aria-label="最近 7 天每日用量"
                  className="relative grid grid-cols-7 gap-1 pl-11 sm:gap-2 sm:pl-12"
                >
                  {trendDays.map((day) => {
                    const label = formatLocalDayLabel(day.day);
                    const selected = activeDay?.day === day.day;
                    const hasTokens = day.totalTokens !== undefined;
                    const isPositive = hasTokens && (day.totalTokens ?? 0) > 0;
                    const isRealZero = hasTokens && day.totalTokens === 0;
                    const isUnmeasured = !hasTokens && day.tasks > 0;
                    const heightPct =
                      isPositive && maxDayTokens > 0
                        ? Math.max(8, Math.round(((day.totalTokens ?? 0) / maxDayTokens) * 100))
                        : 0;

                    return (
                      <button
                        key={day.day}
                        type="button"
                        role="option"
                        aria-selected={selected}
                        onClick={() => setSelectedDayKey(day.day)}
                        onMouseEnter={() => setSelectedDayKey(day.day)}
                        className={cn(
                          'group flex flex-col items-center rounded-xl px-0.5 pt-1.5 pb-1.5 transition-colors outline-none focus-visible:ring-2 focus-visible:ring-ring',
                          selected ? 'bg-secondary/65' : 'hover:bg-muted/60',
                        )}
                      >
                        {/* Value label above track */}
                        <span
                          className={cn(
                            'mb-1 h-3.5 font-mono text-[10px] leading-none tabular-nums transition-opacity',
                            isPositive
                              ? selected
                                ? 'font-semibold text-primary opacity-100'
                                : 'text-muted-foreground opacity-80 group-hover:opacity-100'
                              : isRealZero
                                ? 'font-medium text-accent-foreground'
                                : 'opacity-0',
                          )}
                        >
                          {isPositive
                            ? formatCompactNumber(day.totalTokens ?? 0)
                            : isRealZero
                              ? '0'
                              : '·'}
                        </span>

                        {/* Bar track */}
                        <div className="relative flex h-28 w-full items-end justify-center sm:h-32">
                          {isPositive ? (
                            <div
                              className={cn(
                                'w-full max-w-8 rounded-t-lg transition-all duration-300',
                                selected
                                  ? 'bg-primary shadow-xs'
                                  : 'bg-emerald-700/75 group-hover:bg-primary/90',
                              )}
                              style={{ height: `${heightPct}%` }}
                            />
                          ) : isRealZero ? (
                            <div className="h-1 w-6 rounded-full bg-emerald-600" />
                          ) : isUnmeasured ? (
                            <div
                              className="flex h-10 w-full max-w-8 flex-col items-center justify-center rounded-t-lg border border-dashed border-amber-600/50 bg-amber-500/8 px-0.5"
                              title="当日有任务但未上报 Token 用量"
                            >
                              <span className="text-[9px] leading-tight text-amber-800">未上报</span>
                            </div>
                          ) : (
                            <div className="h-1 w-4 rounded-full bg-border" />
                          )}
                        </div>

                        {/* Day label */}
                        <div className="mt-2 flex flex-col items-center gap-0.5">
                          <span
                            className={cn(
                              'flex items-center gap-1 text-[11px] leading-none tabular-nums',
                              selected ? 'font-semibold text-foreground' : 'text-muted-foreground',
                            )}
                          >
                            {label.short}
                            {label.isToday && (
                              <span aria-label="今天" className="size-1.5 rounded-full bg-emerald-600" />
                            )}
                          </span>
                          <span className="text-[10px] leading-none text-muted-foreground/80 tabular-nums">
                            {day.tasks > 0 ? `${day.tasks} 任务` : '—'}
                          </span>
                        </div>
                      </button>
                    );
                  })}
                </div>
              </div>

              {/* Selected Day Detail Readout */}
              {activeDay && (
                <div className="rounded-xl border border-border/75 bg-sidebar/50 px-3 py-2.5 text-xs">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <span className="font-semibold text-foreground">
                      {formatLocalDayLabel(activeDay.day).full}
                    </span>
                    <div className="flex flex-wrap items-center gap-2 tabular-nums">
                      <span className="font-mono font-semibold text-primary">
                        {activeDay.totalTokens !== undefined
                          ? `${formatExactInt(activeDay.totalTokens)} tokens`
                          : activeDay.tasks > 0
                            ? 'Token 未上报'
                            : '无任务'}
                      </span>
                      <span className="text-muted-foreground">
                        · {activeDay.tasks} 个任务（已计量 {activeDay.measured}/{activeDay.tasks}）
                      </span>
                    </div>
                  </div>
                  {activeScope === 'all' && activeDay.byDevice.length > 0 && (
                    <div className="mt-2 flex flex-wrap gap-1.5 border-t border-border/60 pt-2">
                      {activeDay.byDevice.map((item) => (
                        <span
                          key={item.deviceName}
                          className="inline-flex items-center gap-1.5 rounded-full border border-border/70 bg-background px-2 py-0.5 text-[11px] text-muted-foreground tabular-nums"
                        >
                          <span className="font-medium text-foreground">{item.deviceLabel}</span>
                          <span className="font-mono">
                            {item.totalTokens !== undefined
                              ? formatCompactNumber(item.totalTokens)
                              : '未上报'}
                          </span>
                          <span>
                            ({item.measured}/{item.tasks})
                          </span>
                        </span>
                      ))}
                    </div>
                  )}
                </div>
              )}
            </CardContent>
          </Card>

          {/* Running Tasks across Fleet */}
          <Card className="flex flex-col rounded-2xl border border-border/80 bg-background py-0 shadow-2xs ring-0 xl:col-span-5">
            <CardHeader className="flex-row items-center justify-between border-b border-border/70 px-4 py-3.5 sm:px-5">
              <CardTitle className="flex items-center gap-2 text-sm font-semibold sm:text-base">
                <Activity className="size-4 shrink-0 text-accent-foreground" aria-hidden="true" />
                运行中任务
              </CardTitle>
              <Badge variant="secondary" className="tabular-nums">
                {runningJobs.length}
              </Badge>
            </CardHeader>

            <CardContent className="flex-1 p-2.5 sm:p-3">
              {!runningJobs.length ? (
                <div className="flex h-full min-h-44 flex-col items-center justify-center gap-2.5 rounded-xl border border-dashed border-border/80 bg-muted/25 px-4 py-8 text-center">
                  <Bot className="size-6 text-muted-foreground/70" aria-hidden="true" />
                  <div className="space-y-0.5">
                    <p className="text-sm font-medium text-foreground">暂无运行中的任务</p>
                    <p className="text-xs text-muted-foreground">
                      进入任意设备工作区或使用快捷面板快速派发任务。
                    </p>
                  </div>
                  <Button
                    type="button"
                    size="sm"
                    variant="outline"
                    className="mt-1 rounded-xl"
                    onClick={() => openPanel({ kind: 'palette' })}
                  >
                    <Zap className="size-3.5 text-accent-foreground" aria-hidden="true" />
                    快捷派单
                  </Button>
                </div>
              ) : (
                <div className="flex max-h-80 flex-col gap-1.5 overflow-y-auto overscroll-contain">
                  {runningJobs.map(({ device, job, mineApproval }) => {
                    const started = formatRelativePast(job.started, nowMs);
                    const usageInfo = analyzeTokenUsage(job.usage);
                    const isShell = job.interactive || job.kind === 'terminal';
                    return (
                      <button
                        key={`${device.name}:${job.id}`}
                        type="button"
                        onClick={() => choose(device.name, job)}
                        className={cn(
                          'flex w-full items-start gap-2.5 rounded-xl border px-3 py-2.5 text-left transition-colors outline-none focus-visible:ring-2 focus-visible:ring-ring',
                          mineApproval
                            ? 'border-amber-600/30 bg-amber-50/60 hover:bg-amber-50'
                            : 'border-border/70 bg-background hover:bg-muted/50',
                        )}
                      >
                        <span
                          aria-hidden="true"
                          className={cn(
                            'mt-1.5 size-2 shrink-0 rounded-full',
                            mineApproval || job.approval_id
                              ? 'bg-amber-600'
                              : job.state === 'running'
                                ? 'bg-emerald-600'
                                : 'bg-amber-500',
                          )}
                        />
                        <div className="min-w-0 flex-1 space-y-1">
                          <div className="flex min-w-0 items-center gap-1.5">
                            {isShell && (
                              <SquareTerminal
                                className="size-3.5 shrink-0 text-muted-foreground"
                                aria-hidden="true"
                              />
                            )}
                            <span className="truncate text-sm font-medium text-foreground">
                              {job.title}
                            </span>
                            <Badge
                              variant="secondary"
                              className={cn(
                                'ml-auto shrink-0 px-1.5 text-[10px]',
                                mineApproval && 'bg-amber-500/20 text-amber-900',
                              )}
                            >
                              {mineApproval
                                ? '待你审批'
                                : job.approval_id
                                  ? `待 ${job.owner} 审批`
                                  : labels[job.state]}
                            </Badge>
                          </div>
                          <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5 text-xs text-muted-foreground">
                            <span className="font-medium text-foreground/80">{deviceLabel(device)}</span>
                            {job.agent && (
                              <span className="inline-flex items-center gap-1">
                                <HarnessIcon agent={job.agent} className="size-3.5" />
                                {harnessName(job.agent)}
                              </span>
                            )}
                            {usageInfo.contextPct !== undefined && (
                              <span className="font-mono text-[11px] text-accent-foreground tabular-nums">
                                上下文 {formatPercent(usageInfo.contextPct)}
                              </span>
                            )}
                            <span className="ml-auto text-[11px] tabular-nums" title={started.full}>
                              {started.short}
                            </span>
                          </div>
                        </div>
                      </button>
                    );
                  })}
                </div>
              )}
            </CardContent>
          </Card>
        </div>

        {/* Section 3: Recent Tasks */}
        <Card className="rounded-2xl border border-border/80 bg-background py-0 shadow-2xs ring-0">
          <CardHeader className="flex-row flex-wrap items-center justify-between gap-2 border-b border-border/70 px-4 py-3.5 sm:px-5">
            <div className="flex items-center gap-2">
              <CardTitle className="flex items-center gap-2 text-sm font-semibold sm:text-base">
                <History className="size-4 shrink-0 text-accent-foreground" aria-hidden="true" />
                近期任务
              </CardTitle>
              <span className="text-xs text-muted-foreground tabular-nums">
                {activeScope === 'all'
                  ? `全部设备 · ${recentTasks.length} 条`
                  : `${deviceLabel(sortedDevices.find((d) => d.name === activeScope) ?? { name: activeScope, alias: '', os: '', online: false })} · ${recentTasks.length} 条`}
              </span>
            </div>
            {activeScope !== 'all' && (
              <Button
                type="button"
                variant="ghost"
                size="xs"
                onClick={() => setUsageScope('all')}
                className="text-xs text-accent-foreground"
              >
                查看全部设备
              </Button>
            )}
          </CardHeader>

          <CardContent className="p-2.5 sm:p-3">
            {!recentTasks.length ? (
              <p className="py-8 text-center text-sm text-muted-foreground">暂无近期任务记录</p>
            ) : (
              <div className="divide-y divide-border/60">
                {recentTasks.map(({ device, job }) => {
                  const started = formatRelativePast(job.started, nowMs);
                  const usageInfo = analyzeTokenUsage(job.usage);
                  const mineApproval = canWebApproveJob(job, accountName);
                  const isCommand = job.kind === 'terminal' && !job.interactive;

                  return (
                    <button
                      key={`${device.name}:${job.id}`}
                      type="button"
                      onClick={() => choose(device.name, job)}
                      className="flex w-full flex-col gap-1.5 rounded-xl px-3 py-2.5 text-left transition-colors outline-none hover:bg-muted/55 focus-visible:ring-2 focus-visible:ring-ring sm:flex-row sm:items-center sm:gap-3"
                    >
                      <div className="min-w-0 flex-1 space-y-1">
                        <div className="flex min-w-0 items-center gap-2">
                          <span
                            aria-hidden="true"
                            className={cn(
                              'size-2 shrink-0 rounded-full bg-muted-foreground/45',
                              job.state === 'running' && 'bg-emerald-600',
                              (job.approval_id || job.state === 'queued' || job.state === 'stopping') &&
                                'bg-amber-600',
                              job.state === 'done' && 'bg-emerald-600/80',
                              (job.state === 'failed' || job.state === 'interrupted') &&
                                'bg-destructive',
                            )}
                          />
                          <span
                            className={cn(
                              'truncate text-sm font-medium text-foreground',
                              isCommand && 'font-mono text-[13px]',
                            )}
                          >
                            {job.title}
                          </span>
                          <Badge
                            variant={job.state === 'failed' ? 'destructive' : 'secondary'}
                            className={cn(
                              'shrink-0 px-1.5 text-[10px]',
                              mineApproval && 'bg-amber-500/20 text-amber-900',
                            )}
                          >
                            {mineApproval
                              ? '待你审批'
                              : job.approval_id
                                ? '等待审批'
                                : labels[job.state]}
                          </Badge>
                        </div>

                        <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5 pl-4 text-xs text-muted-foreground">
                          <span className="inline-flex items-center gap-1 font-medium text-foreground/80">
                            <Laptop className="size-3 shrink-0" aria-hidden="true" />
                            {deviceLabel(device)}
                          </span>
                          {job.agent ? (
                            <span className="inline-flex items-center gap-1">
                              <HarnessIcon agent={job.agent} className="size-3.5" />
                              {harnessName(job.agent)}
                            </span>
                          ) : (
                            <span>{isCommand ? '命令' : '子代理'}</span>
                          )}
                          {job.kind === 'agent' && (job.model || job.effort) && (
                            <ModelLabel
                              className="max-w-44 text-xs text-accent-foreground"
                              title={settingsText(job)}
                            >
                              {settingsText(job, true)}
                            </ModelLabel>
                          )}
                          <code className="font-mono text-[11px] opacity-75">{job.id.slice(0, 7)}</code>
                        </div>
                      </div>

                      {/* Right: Honest usage summary & timestamp */}
                      <div className="flex shrink-0 flex-wrap items-center justify-between gap-2 pl-4 text-xs sm:flex-col sm:items-end sm:justify-center sm:gap-1 sm:pl-0">
                        <div className="flex flex-wrap items-center gap-1.5 font-mono text-[11px] tabular-nums">
                          {usageInfo.totalTokens !== undefined ? (
                            <span
                              className="rounded-full bg-secondary/75 px-2 py-0.5 font-medium text-primary"
                              title={`本次任务累计：${formatExactInt(usageInfo.totalTokens)} tokens`}
                            >
                              累计 {formatCompactNumber(usageInfo.totalTokens)}
                            </span>
                          ) : null}
                          {usageInfo.contextPct !== undefined ? (
                            <span
                              className="rounded-full border border-border/80 bg-background px-2 py-0.5 text-muted-foreground"
                              title={
                                usageInfo.contextUsed !== undefined &&
                                usageInfo.contextLimit !== undefined
                                  ? `当前上下文：${formatExactInt(usageInfo.contextUsed)} / ${formatExactInt(usageInfo.contextLimit)}`
                                  : undefined
                              }
                            >
                              上下文 {formatPercent(usageInfo.contextPct)}
                            </span>
                          ) : usageInfo.contextUsed !== undefined ? (
                            <span className="rounded-full border border-border/80 bg-background px-2 py-0.5 text-muted-foreground">
                              上下文 {formatCompactNumber(usageInfo.contextUsed)}
                            </span>
                          ) : null}
                          {usageInfo.totalTokens === undefined && !usageInfo.hasContext && (
                            <span className="font-sans text-[11px] text-muted-foreground/80">
                              用量未上报
                            </span>
                          )}
                        </div>
                        <span
                          className="inline-flex items-center gap-1 text-[11px] text-muted-foreground tabular-nums"
                          title={started.full}
                        >
                          <Clock className="size-3 opacity-70" aria-hidden="true" />
                          {started.short}
                        </span>
                      </div>
                    </button>
                  );
                })}
              </div>
            )}
          </CardContent>
        </Card>
      </div>
      <FileApprovalDialog />
    </main>
  );
}

function KpiTile({
  label,
  value,
  valueTitle,
  sub,
  accent,
}: {
  label: string;
  value: string;
  valueTitle?: string;
  sub: string;
  accent: 'emerald' | 'amber' | 'primary' | 'neutral';
}) {
  return (
    <div
      className={cn(
        'flex min-w-0 flex-col justify-between gap-1.5 rounded-2xl border bg-background px-3.5 py-3 shadow-2xs sm:px-4 sm:py-3.5',
        accent === 'amber' ? 'border-amber-600/30 bg-amber-50/40' : 'border-border/80',
      )}
    >
      <span className="truncate text-xs font-medium text-muted-foreground">{label}</span>
      <span
        title={valueTitle}
        className={cn(
          'truncate text-xl font-semibold tracking-tight tabular-nums sm:text-2xl',
          accent === 'amber'
            ? 'text-amber-900'
            : accent === 'emerald'
              ? 'text-accent-foreground'
              : accent === 'primary'
                ? 'text-primary'
                : 'text-foreground',
        )}
      >
        {value}
      </span>
      <span className="truncate text-[11px] text-muted-foreground">{sub}</span>
    </div>
  );
}

function DeviceOverviewCard({
  device,
  accountName,
  connected,
  catalog,
  status,
  quotas,
  nowMs,
  refreshing,
  onOpenDevice,
  onOpenJob,
  onOpenFileApproval,
  onRefresh,
}: {
  device: Device;
  accountName: string;
  connected: boolean;
  catalog?: Catalog;
  status?: FleetStatus;
  quotas?: Record<string, HarnessQuota>;
  nowMs: number;
  refreshing: boolean;
  onOpenDevice: () => void;
  onOpenJob: (job: Job) => void;
  onOpenFileApproval: (approval: FileApproval) => void;
  onRefresh: () => void;
}) {
  const label = deviceLabel(device);
  const project = catalog?.project || status?.project || '';
  const running = device.online
    ? (status?.jobs ?? []).filter((job) => live(job) || !!job.approval_id)
    : [];
  const deviceFileApprovals = fileApprovalsForDevice(device, status, nowMs);
  const myApprovalCount =
    running.filter((job) => canWebApproveJob(job, accountName)).length + deviceFileApprovals.length;

  const harnessIds = useMemo(() => {
    const ids: string[] = [];
    const seen = new Set<string>();
    for (const id of Object.keys(catalog?.agents ?? {})) {
      if (!seen.has(id)) {
        seen.add(id);
        ids.push(id);
      }
    }
    for (const id of Object.keys(quotas ?? {})) {
      if (!seen.has(id)) {
        seen.add(id);
        ids.push(id);
      }
    }
    return ids;
  }, [catalog, quotas]);

  return (
    <Card className="flex flex-col gap-0 rounded-2xl border border-border/80 bg-background py-0 shadow-2xs ring-0">
      {/* Card Header */}
      <div className="flex items-start justify-between gap-2 border-b border-border/70 px-4 py-3.5">
        <div className="min-w-0 flex-1 space-y-1">
          <div className="flex min-w-0 flex-wrap items-center gap-1.5">
            <span
              aria-hidden="true"
              className={cn(
                'size-2 shrink-0 rounded-full',
                device.online ? 'bg-emerald-600' : 'bg-muted-foreground/45',
              )}
            />
            <h3 className="truncate text-base font-semibold text-foreground">{label}</h3>
            {device.alias && device.alias !== device.name && (
              <code className="max-w-32 truncate rounded bg-muted px-1.5 py-0.5 font-mono text-[11px] text-muted-foreground">
                {device.name}
              </code>
            )}
            <Badge
              variant="secondary"
              className={cn(
                'h-5 shrink-0 px-1.5 text-[10px]',
                device.online ? 'bg-emerald-500/12 text-emerald-800' : 'bg-muted text-muted-foreground',
              )}
            >
              {device.online ? '在线' : '离线'}
            </Badge>
            {myApprovalCount > 0 && (
              <Badge
                variant="secondary"
                className="h-5 shrink-0 border border-amber-600/25 bg-amber-500/15 px-1.5 text-[10px] text-amber-900"
              >
                待审批 {myApprovalCount}
              </Badge>
            )}
          </div>

          <div className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-0.5 text-xs text-muted-foreground">
            <span className="shrink-0">{device.os || '系统未知'}</span>
            {project ? (
              <Tooltip>
                <TooltipTrigger asChild>
                  <span className="inline-flex min-w-0 max-w-full items-center gap-1 font-mono text-[11px] text-muted-foreground">
                    <FolderGit2 className="size-3 shrink-0 opacity-75" aria-hidden="true" />
                    <span className="truncate">{project}</span>
                  </span>
                </TooltipTrigger>
                <TooltipContent side="bottom" className="wrap-anywhere">
                  {project}
                </TooltipContent>
              </Tooltip>
            ) : (
              <span className="text-[11px] text-muted-foreground/75">
                {device.online ? '项目路径获取中…' : '离线'}
              </span>
            )}
          </div>
        </div>

        <div className="flex shrink-0 items-center gap-1">
          <Button
            type="button"
            variant="ghost"
            size="icon-sm"
            disabled={!connected || !device.online || refreshing}
            aria-label={`刷新 ${label} 用量与额度`}
            title={device.online ? `刷新 ${label} 用量与额度` : '设备离线'}
            onClick={onRefresh}
            className="text-muted-foreground hover:text-foreground"
          >
            <RefreshCw
              className={cn('size-3.5', refreshing && 'motion-safe:animate-spin')}
              aria-hidden="true"
            />
          </Button>
          <Button
            type="button"
            size="sm"
            variant={device.online ? 'default' : 'outline'}
            data-open-device={device.name}
            onClick={onOpenDevice}
            className="h-8 gap-1 rounded-xl px-2.5 text-xs"
          >
            进入工作区
            <ArrowUpRight className="size-3.5" aria-hidden="true" />
          </Button>
        </div>
      </div>

      {/* Running jobs & pending file approvals mini-strip inside device card */}
      {(running.length > 0 || deviceFileApprovals.length > 0) && (
        <div className="flex flex-wrap items-center gap-1.5 border-b border-border/60 bg-sidebar/40 px-4 py-2">
          {running.length > 0 && (
            <>
              <span className="text-[11px] font-medium text-muted-foreground tabular-nums">
                运行中 ({running.length})
              </span>
              {running.slice(0, 3).map((job) => {
                const mine = canWebApproveJob(job, accountName);
                return (
                  <button
                    key={job.id}
                    type="button"
                    onClick={() => onOpenJob(job)}
                    className={cn(
                      'inline-flex max-w-full items-center gap-1.5 rounded-full border px-2 py-0.5 text-[11px] transition-colors outline-none focus-visible:ring-2 focus-visible:ring-ring',
                      mine
                        ? 'border-amber-600/35 bg-amber-500/15 font-medium text-amber-950 hover:bg-amber-500/25'
                        : 'border-border/80 bg-background text-foreground hover:bg-secondary/70',
                    )}
                  >
                    <span
                      aria-hidden="true"
                      className={cn(
                        'size-1.5 shrink-0 rounded-full',
                        mine || job.approval_id ? 'bg-amber-600' : 'bg-emerald-600',
                      )}
                    />
                    <span className="max-w-40 truncate">{job.title}</span>
                    {mine && <span className="shrink-0 text-[10px]">审批</span>}
                  </button>
                );
              })}
              {running.length > 3 && (
                <span className="text-[11px] text-muted-foreground tabular-nums">
                  +{running.length - 3}
                </span>
              )}
            </>
          )}
          {deviceFileApprovals.length > 0 && (
            <>
              <span className="text-[11px] font-medium text-amber-900 tabular-nums">
                待审批文件 ({deviceFileApprovals.length})
              </span>
              {deviceFileApprovals.slice(0, 3).map((approval) => (
                <button
                  key={`file:${approval.id}`}
                  type="button"
                  data-device-file-approval={approval.id}
                  onClick={() => onOpenFileApproval(approval)}
                  className="inline-flex max-w-full items-center gap-1.5 rounded-full border border-amber-600/35 bg-amber-500/15 px-2 py-0.5 text-[11px] font-medium text-amber-950 transition-colors outline-none hover:bg-amber-500/25 focus-visible:ring-2 focus-visible:ring-ring"
                >
                  <FilePenLine className="size-3 shrink-0 text-amber-800" aria-hidden="true" />
                  <span className="max-w-36 truncate">{fileApprovalActionLabel(approval.action)}</span>
                  <span className="shrink-0 text-[10px]">审批</span>
                </button>
              ))}
              {deviceFileApprovals.length > 3 && (
                <span className="text-[11px] text-amber-900 tabular-nums">
                  +{deviceFileApprovals.length - 3}
                </span>
              )}
            </>
          )}
        </div>
      )}

      {/* Harnesses & Actual Quotas */}
      <div className="flex-1 p-3.5 sm:p-4">
        {!harnessIds.length ? (
          <div className="rounded-xl border border-dashed border-border/80 bg-muted/25 px-3 py-4 text-center text-xs text-muted-foreground">
            {!device.online
              ? '设备离线，暂无代理与额度记录'
              : catalog === undefined
                ? '正在获取该设备的代理目录与额度…'
                : '该设备未配置可用代理'}
          </div>
        ) : (
          <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-2">
            {harnessIds.map((agentId) => {
              const quota = quotas?.[agentId];
              const windows = quota?.windows ?? [];
              const hasWindows = windows.length > 0;
              const modelCount = catalog?.agents?.[agentId]?.models?.length;
              const updatedAt = finiteNum(quota?.updated_at);
              const updatedPast =
                updatedAt !== undefined ? formatRelativePast(updatedAt, nowMs) : undefined;

              return (
                <div
                  key={agentId}
                  className="flex min-w-0 flex-col gap-2 rounded-xl border border-border/75 bg-sidebar/35 p-2.5"
                >
                  <div className="flex min-w-0 items-center justify-between gap-1.5">
                    <div className="flex min-w-0 items-center gap-1.5">
                      <HarnessIcon agent={agentId} className="size-4 shrink-0" />
                      <span className="truncate text-xs font-semibold text-foreground">
                        {harnessName(agentId)}
                      </span>
                    </div>
                    {hasWindows && quota?.stale ? (
                      <StaleTag updatedAt={quota.updated_at} nowMs={nowMs} />
                    ) : modelCount !== undefined ? (
                      <span className="shrink-0 text-[10px] text-muted-foreground tabular-nums">
                        {modelCount} 模型
                      </span>
                    ) : null}
                  </div>

                  {hasWindows ? (
                    <div className="space-y-1.5">
                      {windows.map((win, idx) => (
                        <QuotaWindowRow
                          key={`${agentId}-${win.label}-${idx}`}
                          window={win}
                          nowMs={nowMs}
                          compact
                        />
                      ))}
                      {updatedPast && !quota?.stale && (
                        <p
                          className="text-right text-[10px] text-muted-foreground/80 tabular-nums"
                          title={`更新于 ${updatedPast.full}`}
                        >
                          更新于 {updatedPast.short}
                        </p>
                      )}
                    </div>
                  ) : (
                    <p className="py-1.5 text-[11px] text-muted-foreground">
                      {!device.online
                        ? '设备离线，额度不可用'
                        : quotas === undefined
                          ? '额度数据加载中…'
                          : '未提供额度信息'}
                    </p>
                  )}
                </div>
              );
            })}
          </div>
        )}
      </div>
    </Card>
  );
}
