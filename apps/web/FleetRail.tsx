import { FilePenLine, ShieldAlert, Zap } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip';
import { cn } from '@/lib/utils';
import { canWebApproveJob } from './control';
import {
  collectPendingFileApprovals,
  fileApprovalActionLabel,
  fileApprovalsForDevice,
} from './fileApprovals';
import { useFleet } from './fleet';
import { live } from './types';
import { useNow } from './usageFormat';

type Props = {
  onNavigate?: () => void;
};

const shortcutHint =
  typeof navigator !== 'undefined' &&
  /Mac|iPhone|iPad|iPod/i.test(navigator.platform || navigator.userAgent)
    ? '⌘K'
    : 'Ctrl+K';

function projectName(path?: string) {
  if (!path) return '';
  const trimmed = path.replace(/[\\/]+$/, '');
  return trimmed ? trimmed.split(/[\\/]/).pop() || trimmed : path;
}

export function FleetRail({ onNavigate }: Props) {
  const { devices, target, remote, catalog, status, choose, openPanel, openFileApproval } = useFleet();
  const nowMs = useNow(30_000);
  const onlineCount = devices.filter((device) => device.online).length;
  const allFileApprovals = collectPendingFileApprovals(devices, status, nowMs);

  return (
    <section id="fleetRail" aria-label="多设备快切" className="flex shrink-0 flex-col">
      <div className="px-3 pb-2">
        <Button
          id="quickPalette"
          type="button"
          variant="ghost"
          className="h-8 w-full justify-between rounded-lg border border-border/65 bg-background/65 px-2.5 text-left text-xs font-medium text-foreground/85 hover:bg-background"
          onClick={() => {
            onNavigate?.();
            openPanel({ kind: 'palette' });
          }}
        >
          <span className="flex min-w-0 items-center gap-2">
            <Zap className="size-3.5 shrink-0 text-muted-foreground" aria-hidden="true" />
            <span className="truncate">快捷面板</span>
          </span>
          <kbd className="shrink-0 rounded border border-border/70 bg-muted/60 px-1.5 py-0.25 font-sans text-[10px] font-medium text-muted-foreground">
            {shortcutHint}
          </kbd>
        </Button>
      </div>
      {allFileApprovals.length > 0 && (
        <div
          data-fleet-file-approvals={allFileApprovals.length}
          className="mx-3 mb-2 rounded-lg border border-amber-600/30 bg-amber-50/85 p-2"
        >
          <div className="mb-1.5 flex items-center justify-between gap-1.5 px-0.5 text-[11px] font-semibold text-amber-950">
            <span className="flex items-center gap-1">
              <FilePenLine className="size-3.5 shrink-0 text-amber-800" aria-hidden="true" />
              待审批文件
            </span>
            <span className="tabular-nums">{allFileApprovals.length} 项</span>
          </div>
          <ul
            role="list"
            aria-label="待审批文件操作"
            className="flex max-h-28 flex-col gap-1 overflow-y-auto overscroll-contain"
          >
            {allFileApprovals.map(({ device, target: approvalTarget, approval }) => {
              const deviceName = device.alias || device.name;
              const actionText = fileApprovalActionLabel(approval.action);
              return (
                <li key={`${approvalTarget}:${approval.id}`}>
                  <button
                    type="button"
                    data-rail-file-approval={approval.id}
                    data-rail-file-target={approvalTarget}
                    aria-label={`审批 ${deviceName} 的${actionText}`}
                    onClick={() => {
                      onNavigate?.();
                      openFileApproval?.(approvalTarget, approval);
                    }}
                    className="flex w-full min-w-0 items-center gap-1.5 rounded-md border border-amber-600/20 bg-background/95 px-2 py-1 text-left text-[11px] transition-colors outline-none hover:border-amber-600/45 hover:bg-background focus-visible:ring-2 focus-visible:ring-ring"
                  >
                    <span className="min-w-0 flex-1 truncate font-medium text-foreground">
                      {deviceName} · {actionText}
                    </span>
                    <span className="shrink-0 rounded bg-amber-600 px-1.5 py-0.5 text-[10px] font-medium text-white">
                      审批
                    </span>
                  </button>
                </li>
              );
            })}
          </ul>
        </div>
      )}
      <div className="flex items-center justify-between gap-2 px-3.5 pb-1">
        <h2 className="text-[11px] font-medium text-muted-foreground">设备</h2>
        <span className="text-[11px] text-muted-foreground tabular-nums">
          {onlineCount}/{devices.length} 在线
        </span>
      </div>
      <div className="max-h-[min(10.5rem,26dvh)] overflow-x-hidden overflow-y-auto overscroll-contain px-2.5 pb-2">
        {!devices.length ? (
          <p className="px-2 py-2 text-xs text-muted-foreground">暂无设备</p>
        ) : (
          <ul role="list" className="flex flex-col gap-0.5">
            {devices.map((device) => {
              const active = device.name === target;
              const info = status(device.name);
              const project = info?.project || catalog(device.name)?.project;
              const dir = projectName(project);
              const running = device.online
                ? (info?.jobs ?? []).filter((job) => live(job) && !job.interactive)
                : [];
              const approvals = running.filter((job) => canWebApproveJob(job, remote.cfg.name));
              const fileApprovals = fileApprovalsForDevice(device, info, nowMs);
              const label = device.alias || device.name;
              const fullTitle = [
                device.alias ? `${device.alias} (${device.name})` : device.name,
                device.online ? '在线' : '离线',
                project,
              ]
                .filter(Boolean)
                .join(' · ');

              return (
                <li
                  key={device.name}
                  data-device={device.name}
                  className={cn(
                    'flex min-w-0 items-center gap-1 rounded-lg p-0.5 transition-colors',
                    active ? 'bg-background shadow-2xs ring-1 ring-border/70' : 'hover:bg-background/60',
                  )}
                >
                  <button
                    type="button"
                    aria-current={active ? 'true' : undefined}
                    title={fullTitle}
                    onClick={() => {
                      onNavigate?.();
                      choose(device.name);
                    }}
                    className="flex min-w-0 flex-1 flex-col items-start gap-0.5 rounded-md px-2 py-1.5 text-left outline-none focus-visible:ring-2 focus-visible:ring-ring"
                  >
                    <span className="flex w-full min-w-0 items-center gap-1.5">
                      <span
                        aria-hidden="true"
                        className={cn(
                          'size-1.5 shrink-0 rounded-full bg-muted-foreground/45',
                          device.online && 'bg-emerald-600',
                        )}
                      />
                      <span className="min-w-0 flex-1 truncate text-[13px] font-medium text-foreground">
                        {label}
                      </span>
                      <span className="sr-only">{device.online ? '在线' : '离线'}</span>
                      {running.length > 0 && (
                        <span
                          className="inline-flex shrink-0 items-center rounded-full bg-secondary px-1.5 py-0.5 text-[10px] leading-none font-medium text-accent-foreground tabular-nums"
                          title={`${running.length} 个任务运行中`}
                          aria-label={`${running.length} 个任务运行中`}
                        >
                          运行 {running.length}
                        </span>
                      )}
                    </span>
                    <span
                      className={cn(
                        'w-full truncate pl-3 text-[11px] text-muted-foreground',
                        device.online && dir && 'font-mono',
                      )}
                    >
                      {!device.online ? '离线' : dir || device.os || '在线'}
                    </span>
                  </button>
                  {approvals.length > 0 && (
                    <Tooltip>
                      <TooltipTrigger asChild>
                        <button
                          type="button"
                          aria-label={`处理 ${label} 的待审批任务${approvals.length > 1 ? `（共 ${approvals.length} 项）` : ''}`}
                          onClick={() => {
                            onNavigate?.();
                            choose(device.name, approvals[0]);
                          }}
                          className="inline-flex h-7 shrink-0 items-center gap-1 rounded-lg border border-amber-600/25 bg-amber-500/15 px-1.5 text-[11px] font-medium text-amber-800 transition-colors outline-none hover:bg-amber-500/25 focus-visible:ring-2 focus-visible:ring-ring tabular-nums"
                        >
                          <ShieldAlert className="size-3.5 shrink-0" aria-hidden="true" />
                          <span>{approvals.length > 1 ? `审批 ${approvals.length}` : '审批'}</span>
                        </button>
                      </TooltipTrigger>
                      <TooltipContent side="right" className="max-w-56 wrap-anywhere">
                        待审批：{approvals[0].title}
                      </TooltipContent>
                    </Tooltip>
                  )}
                  {approvals.length === 0 && fileApprovals.length > 0 && (
                    <Tooltip>
                      <TooltipTrigger asChild>
                        <button
                          type="button"
                          data-fleet-file-approval={fileApprovals[0].id}
                          data-fleet-file-target={device.name}
                          aria-label={`处理 ${label} 的待审批文件操作${fileApprovals.length > 1 ? `（共 ${fileApprovals.length} 项）` : ''}`}
                          onClick={() => {
                            onNavigate?.();
                            openFileApproval?.(device.name, fileApprovals[0]);
                          }}
                          className="inline-flex h-7 shrink-0 items-center gap-1 rounded-lg border border-amber-600/25 bg-amber-500/15 px-1.5 text-[11px] font-medium text-amber-800 transition-colors outline-none hover:bg-amber-500/25 focus-visible:ring-2 focus-visible:ring-ring tabular-nums"
                        >
                          <FilePenLine className="size-3.5 shrink-0" aria-hidden="true" />
                          <span>
                            {fileApprovals.length > 1 ? `文件 ${fileApprovals.length}` : '文件审批'}
                          </span>
                        </button>
                      </TooltipTrigger>
                      <TooltipContent side="right" className="max-w-56 wrap-anywhere">
                        待审批文件：{fileApprovalActionLabel(fileApprovals[0].action)}
                      </TooltipContent>
                    </Tooltip>
                  )}
                </li>
              );
            })}
          </ul>
        )}
      </div>
    </section>
  );
}
