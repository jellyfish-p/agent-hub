import { ShieldAlert, Zap } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip';
import { cn } from '@/lib/utils';
import { useFleet } from './fleet';
import { live, type Job } from './types';

type Props = {
  onNavigate?: () => void;
  onSelectJob?: (job: Job) => void;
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

export function FleetRail({ onNavigate, onSelectJob }: Props) {
  const { devices, target, remote, catalog, status, choose, openPanel } = useFleet();
  const onlineCount = devices.filter((device) => device.online).length;

  return (
    <section id="fleetRail" aria-label="多设备快切" className="flex shrink-0 flex-col">
      <div className="px-3 pb-2.5">
        <Button
          id="quickPalette"
          type="button"
          variant="outline"
          className="h-9 w-full justify-between rounded-xl border-border/90 bg-background/85 px-2.5 text-left text-xs font-medium text-foreground shadow-2xs hover:bg-background"
          onClick={() => {
            onNavigate?.();
            openPanel({ kind: 'palette' });
          }}
        >
          <span className="flex min-w-0 items-center gap-2">
            <Zap className="size-3.5 shrink-0 text-accent-foreground" aria-hidden="true" />
            <span className="truncate">快捷面板</span>
          </span>
          <kbd className="shrink-0 rounded-md border border-border/80 bg-muted/70 px-1.5 py-0.5 font-sans text-[11px] font-medium text-muted-foreground">
            {shortcutHint}
          </kbd>
        </Button>
      </div>
      <div className="flex items-center justify-between gap-2 px-4 pb-1">
        <h2 className="text-xs font-medium text-muted-foreground">设备</h2>
        <span className="text-[11px] text-muted-foreground tabular-nums">
          {onlineCount}/{devices.length} 在线
        </span>
      </div>
      <div className="max-h-[min(11rem,28dvh)] overflow-x-hidden overflow-y-auto overscroll-contain px-2.5 pb-2.5">
        {!devices.length ? (
          <p className="px-2 py-2 text-xs text-muted-foreground">暂无设备</p>
        ) : (
          <ul role="list" className="flex flex-col gap-1">
            {devices.map((device) => {
              const active = device.name === target;
              const info = status(device.name);
              const project = info?.project || catalog(device.name)?.project;
              const dir = projectName(project);
              const running = device.online
                ? (info?.jobs ?? []).filter((job) => live(job) && !job.interactive)
                : [];
              const approvals = running.filter(
                (job) => job.owner === remote.cfg.name && !!job.approval_id,
              );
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
                    'flex min-w-0 items-center gap-1 rounded-xl p-1 transition-colors',
                    active ? 'bg-background shadow-2xs ring-1 ring-border/80' : 'hover:bg-background/60',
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
                    className="flex min-w-0 flex-1 flex-col items-start gap-0.5 rounded-lg px-2 py-1.5 text-left outline-none focus-visible:ring-2 focus-visible:ring-ring"
                  >
                    <span className="flex w-full min-w-0 items-center gap-1.5">
                      <span
                        aria-hidden="true"
                        className={cn(
                          'size-2 shrink-0 rounded-full bg-muted-foreground/45',
                          device.online && 'bg-emerald-600',
                        )}
                      />
                      <span className="min-w-0 flex-1 truncate text-[13px] font-medium text-foreground">
                        {label}
                      </span>
                      <span className="sr-only">{device.online ? '在线' : '离线'}</span>
                      {running.length > 0 && (
                        <span
                          className="inline-flex shrink-0 items-center rounded-full bg-secondary px-1.5 py-0.5 text-[11px] leading-none font-medium text-accent-foreground tabular-nums"
                          title={`${running.length} 个任务运行中`}
                          aria-label={`${running.length} 个任务运行中`}
                        >
                          运行 {running.length}
                        </span>
                      )}
                    </span>
                    <span
                      className={cn(
                        'w-full truncate pl-3.5 text-[11px] text-muted-foreground',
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
                            if (active) onSelectJob?.(approvals[0]);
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
                </li>
              );
            })}
          </ul>
        )}
      </div>
    </section>
  );
}
