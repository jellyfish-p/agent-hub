import { useEffect, useRef, useState } from 'react';
import {
  AlertTriangle,
  Check,
  ChevronDown,
  Folder,
  FolderOpen,
  FolderSearch,
  LoaderCircle,
  RefreshCw,
} from 'lucide-react';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover';
import { Separator } from '@/components/ui/separator';
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip';
import { cn } from '@/lib/utils';
import { harnessName } from './harnesses';
import {
  message,
  type NativeSource,
  type Session,
  type WorkspaceInfo,
  type WorkspaceList,
} from './types';
import { basenameOf, formatUnixTime } from './workspacePath';

type Props = {
  session: Session;
  enabled: boolean;
  defaultProject?: string;
  activeWorkspace: string;
  onSelectWorkspace: (info: WorkspaceInfo) => void;
};

function mergeWorkspaces(
  base: WorkspaceInfo[],
  defaultProject?: string,
  activeWorkspace?: string,
): WorkspaceInfo[] {
  const byPath = new Map<string, WorkspaceInfo>();
  for (const item of base) {
    if (!item.path) continue;
    byPath.set(item.path, item);
  }
  if (defaultProject && !byPath.has(defaultProject)) {
    byPath.set(defaultProject, {
      path: defaultProject,
      name: basenameOf(defaultProject) || defaultProject,
    });
  }
  if (activeWorkspace && !byPath.has(activeWorkspace)) {
    byPath.set(activeWorkspace, {
      path: activeWorkspace,
      name: basenameOf(activeWorkspace) || activeWorkspace,
    });
  }
  const items = [...byPath.values()];
  items.sort((a, b) => {
    if (a.path === defaultProject && b.path !== defaultProject) return -1;
    if (b.path === defaultProject && a.path !== defaultProject) return 1;
    return (b.last_used ?? 0) - (a.last_used ?? 0);
  });
  return items;
}

export function WorkspacePicker({
  session,
  enabled,
  defaultProject,
  activeWorkspace,
  onSelectWorkspace,
}: Props) {
  const { remote, target, available } = session;
  const [open, setOpen] = useState(false);
  const [recent, setRecent] = useState<WorkspaceInfo[]>([]);
  const [loadingList, setLoadingList] = useState(false);
  const [listError, setListError] = useState('');
  const [discovered, setDiscovered] = useState<WorkspaceInfo[] | null>(null);
  const [discovering, setDiscovering] = useState(false);
  const [discoverErrors, setDiscoverErrors] = useState<Partial<Record<NativeSource, string>>>({});
  const [pathInput, setPathInput] = useState('');
  const [openingPath, setOpeningPath] = useState('');
  const [openError, setOpenError] = useState('');

  const seqRef = useRef({ list: 0, discover: 0, open: 0, mounted: true });

  useEffect(() => {
    const state = seqRef.current;
    state.mounted = true;
    return () => {
      state.mounted = false;
      state.list++;
      state.discover++;
      state.open++;
    };
  }, [target]);

  // Reset per-device discovery/loading state if device disconnects or workspace_history toggles.
  useEffect(() => {
    if (!enabled || !available) {
      const state = seqRef.current;
      state.list++;
      state.discover++;
      state.open++;
      setLoadingList(false);
      setDiscovering(false);
      setOpeningPath('');
    }
    if (!enabled) {
      setOpen(false);
      setRecent([]);
      setDiscovered(null);
      setDiscoverErrors({});
      setListError('');
      setOpenError('');
    }
  }, [enabled, available]);

  async function fetchRecent() {
    if (!available || !enabled) return;
    const state = seqRef.current;
    const seq = ++state.list;
    setLoadingList(true);
    setListError('');
    try {
      const res = await remote.peer<WorkspaceList>(target, 'workspace.list', {});
      if (!state.mounted || seq !== state.list) return;
      setRecent(res.workspaces ?? []);
    } catch (error) {
      if (!state.mounted || seq !== state.list) return;
      setListError(message(error));
    } finally {
      if (state.mounted && seq === state.list) setLoadingList(false);
    }
  }

  async function runDiscover() {
    if (!available || !enabled || discovering) return;
    const state = seqRef.current;
    const seq = ++state.discover;
    setDiscovering(true);
    setDiscoverErrors({});
    try {
      const res = await remote.peer<WorkspaceList>(target, 'workspace.list', { discover: true });
      if (!state.mounted || seq !== state.discover) return;
      setDiscovered(res.workspaces ?? []);
      setDiscoverErrors(res.errors ?? {});
    } catch (error) {
      if (!state.mounted || seq !== state.discover) return;
      setOpenError(message(error));
    } finally {
      if (state.mounted && seq === state.discover) setDiscovering(false);
    }
  }

  async function openPath(rawPath: string) {
    const trimmed = rawPath.trim();
    if (!trimmed || !available || !enabled) return;
    const state = seqRef.current;
    const seq = ++state.open;
    setOpeningPath(trimmed);
    setOpenError('');
    try {
      const info = await remote.peer<WorkspaceInfo>(target, 'workspace.open', { path: trimmed });
      if (!state.mounted || seq !== state.open) return;
      setRecent((prev) => {
        const rest = prev.filter((item) => item.path !== info.path);
        return [info, ...rest];
      });
      setPathInput('');
      setOpen(false);
      onSelectWorkspace(info);
    } catch (error) {
      if (!state.mounted || seq !== state.open) return;
      setOpenError(message(error));
    } finally {
      if (state.mounted && seq === state.open) setOpeningPath('');
    }
  }

  if (!available || !defaultProject) return null;

  // Legacy device: preserve read-only tooltip button cleanly in header.
  if (!enabled) {
    return (
      <Tooltip>
        <TooltipTrigger asChild>
          <Button
            id="project"
            variant="ghost"
            size="sm"
            className="hidden h-7 min-w-0 max-w-[14rem] shrink rounded-full px-2 font-mono text-[11px] text-muted-foreground hover:bg-muted/70 sm:flex lg:max-w-[18rem] lg:rounded-lg"
          >
            <Folder className="size-3.5 shrink-0 opacity-70" aria-hidden="true" />
            <span className="truncate">{basenameOf(defaultProject) || defaultProject}</span>
          </Button>
        </TooltipTrigger>
        <TooltipContent side="bottom" className="wrap-anywhere">
          {defaultProject}
        </TooltipContent>
      </Tooltip>
    );
  }

  const currentPath = activeWorkspace || defaultProject;
  const isDefault = currentPath === defaultProject;
  const currentName = basenameOf(currentPath) || currentPath;
  const recentList = mergeWorkspaces(recent, defaultProject, currentPath);
  const recentPaths = new Set(recentList.map((item) => item.path));
  const extraDiscovered = discovered ? discovered.filter((item) => !recentPaths.has(item.path)) : null;
  const errorEntries = Object.entries(discoverErrors).filter(([, err]) => Boolean(err)) as [
    NativeSource,
    string,
  ][];

  return (
    <Popover
      open={open}
      onOpenChange={(next) => {
        setOpen(next);
        if (next) {
          setOpenError('');
          void fetchRecent();
        }
      }}
    >
      <PopoverTrigger asChild>
        <Button
          id="project"
          type="button"
          variant="ghost"
          size="sm"
          data-workspace={currentPath}
          data-workspace-default={isDefault ? 'true' : 'false'}
          aria-label={`切换工作区，当前为 ${currentName}`}
          title={currentPath}
          className={cn(
            'group/ws h-7 min-w-0 max-w-full shrink gap-1.5 rounded-full border border-border/70 bg-muted/40 px-2.5 text-xs font-medium text-foreground shadow-none hover:bg-muted/80 lg:h-7.5 lg:max-w-[16rem] lg:rounded-lg lg:border-transparent lg:bg-muted/45 lg:hover:border-border/70',
            !isDefault &&
              'border-accent-foreground/30 bg-secondary/65 hover:bg-secondary/90 lg:border-accent-foreground/30',
          )}
        >
          <span className="flex min-w-0 items-center gap-1.5">
            {isDefault ? (
              <Folder className="size-3.5 shrink-0 text-muted-foreground" aria-hidden="true" />
            ) : (
              <FolderOpen className="size-3.5 shrink-0 text-accent-foreground" aria-hidden="true" />
            )}
            <span className="truncate font-mono text-[11px] lg:text-xs">{currentName}</span>
            {!isDefault && (
              <span
                className="hidden shrink-0 rounded-full bg-background/85 px-1.5 py-0.5 text-[10px] leading-none font-medium text-accent-foreground ring-1 ring-border/70 min-[520px]:inline"
                aria-label="非默认工作区"
              >
                已切换
              </span>
            )}
          </span>
          <ChevronDown
            aria-hidden="true"
            className="size-3 shrink-0 text-muted-foreground transition-transform duration-150 group-aria-expanded/ws:rotate-180"
          />
        </Button>
      </PopoverTrigger>
      <PopoverContent
        align="end"
        side="bottom"
        sideOffset={6}
        collisionPadding={10}
        avoidCollisions
        data-workspace-popover="true"
        aria-label="切换工作区目录"
        style={{
          maxHeight:
            'min(32rem, var(--radix-popover-content-available-height, calc(100dvh - 24px)), calc(100dvh - 24px))',
        }}
        className="w-[min(24rem,calc(100vw-20px))] gap-0 overflow-hidden p-0"
      >
        <div className="flex shrink-0 items-center justify-between gap-2 border-b border-border/70 px-3.5 py-2.5">
          <div className="min-w-0">
            <h3 className="text-xs font-semibold text-foreground">工作区目录</h3>
            <p className="truncate font-mono text-[11px] text-muted-foreground" title={currentPath}>
              {currentPath}
            </p>
          </div>
          <Button
            type="button"
            variant="ghost"
            size="icon-xs"
            data-workspace-refresh="true"
            aria-label="刷新工作区列表"
            disabled={loadingList}
            onClick={() => void fetchRecent()}
          >
            <RefreshCw className={cn('size-3.5', loadingList && 'motion-safe:animate-spin')} />
          </Button>
        </div>

        <form
          data-workspace-form="true"
          className="flex shrink-0 items-center gap-1.5 border-b border-border/70 bg-muted/25 px-3 py-2.5"
          onSubmit={(event) => {
            event.preventDefault();
            void openPath(pathInput);
          }}
        >
          <Input
            data-workspace-input="true"
            aria-label="输入工作区目录路径"
            placeholder="输入绝对路径或相对默认目录…"
            value={pathInput}
            disabled={!!openingPath}
            autoComplete="off"
            className="h-8 min-w-0 flex-1 bg-background font-mono text-xs"
            onChange={(event) => {
              setPathInput(event.target.value);
              if (openError) setOpenError('');
            }}
          />
          <Button
            type="submit"
            size="sm"
            data-workspace-open="true"
            aria-label="打开工作区目录"
            disabled={!pathInput.trim() || !!openingPath}
            className="h-8 shrink-0 px-3 text-xs"
          >
            {openingPath === pathInput.trim() && openingPath ? (
              <LoaderCircle className="size-3.5 motion-safe:animate-spin" aria-hidden="true" />
            ) : (
              '打开'
            )}
          </Button>
        </form>

        {(openError || listError) && (
          <div
            role="alert"
            data-workspace-error="true"
            className="shrink-0 border-b border-destructive/20 bg-destructive/8 px-3.5 py-2 text-xs wrap-anywhere text-destructive"
          >
            {openError || listError}
          </div>
        )}

        <div className="min-h-0 flex-1 overflow-y-auto overscroll-contain p-2">
          <div className="px-1.5 pb-1 text-[11px] font-medium text-muted-foreground">
            默认与最近工作区
          </div>
          <div data-workspace-list="true" className="flex flex-col gap-0.5">
            {recentList.map((item) => {
              const selected = item.path === currentPath;
              const isDef = item.path === defaultProject;
              const busy = openingPath === item.path;
              const time = formatUnixTime(item.last_used);
              return (
                <button
                  key={item.path}
                  type="button"
                  data-workspace-path={item.path}
                  aria-current={selected ? 'true' : undefined}
                  disabled={!!openingPath}
                  onClick={() => void openPath(item.path)}
                  className={cn(
                    'flex w-full min-w-0 items-start gap-2 rounded-xl px-2.5 py-2 text-left transition-colors outline-none focus-visible:ring-2 focus-visible:ring-ring',
                    selected ? 'bg-secondary/85 text-foreground' : 'hover:bg-muted/80',
                  )}
                >
                  <Folder
                    className={cn(
                      'mt-0.5 size-3.5 shrink-0',
                      selected ? 'text-accent-foreground' : 'text-muted-foreground',
                    )}
                    aria-hidden="true"
                  />
                  <span className="flex min-w-0 flex-1 flex-col gap-0.5">
                    <span className="flex min-w-0 items-center gap-1.5">
                      <span className="truncate text-[13px] font-medium">
                        {item.name || basenameOf(item.path) || item.path}
                      </span>
                      {isDef && (
                        <Badge
                          variant="secondary"
                          className="h-4 shrink-0 px-1.5 text-[10px] font-medium"
                        >
                          默认
                        </Badge>
                      )}
                      {time && (
                        <span className="ml-auto shrink-0 text-[11px] text-muted-foreground tabular-nums">
                          {time}
                        </span>
                      )}
                    </span>
                    <span
                      className="truncate font-mono text-[11px] text-muted-foreground"
                      title={item.path}
                    >
                      {item.path}
                    </span>
                  </span>
                  {busy ? (
                    <LoaderCircle
                      className="mt-0.5 size-4 shrink-0 text-muted-foreground motion-safe:animate-spin"
                      aria-hidden="true"
                    />
                  ) : (
                    selected && (
                      <span className="mt-0.5 flex size-4 shrink-0 items-center justify-center rounded-full bg-primary text-primary-foreground">
                        <Check className="size-2.5" strokeWidth={3} aria-hidden="true" />
                      </span>
                    )
                  )}
                </button>
              );
            })}
          </div>

          <Separator className="my-2" />

          <div data-workspace-discover-section="true" className="space-y-2 px-1">
            <div className="flex items-center justify-between gap-2">
              <span className="text-[11px] font-medium text-muted-foreground">发现本机项目目录</span>
              <Button
                type="button"
                variant="outline"
                size="xs"
                data-workspace-discover="true"
                aria-label="扫描本机原生项目目录"
                disabled={discovering || !!openingPath}
                onClick={() => void runDiscover()}
                className="h-7 gap-1 rounded-lg px-2 text-[11px]"
              >
                {discovering ? (
                  <LoaderCircle className="size-3 motion-safe:animate-spin" aria-hidden="true" />
                ) : (
                  <FolderSearch className="size-3" aria-hidden="true" />
                )}
                {discovering ? '扫描中…' : discovered ? '重新扫描' : '扫描原生目录'}
              </Button>
            </div>

            {errorEntries.length > 0 && (
              <div
                role="status"
                data-workspace-discover-errors="true"
                className="space-y-1 rounded-xl border border-amber-600/25 bg-amber-500/10 px-2.5 py-2 text-[11px] text-amber-900"
              >
                <div className="flex items-center gap-1.5 font-medium">
                  <AlertTriangle className="size-3.5 shrink-0 text-amber-700" aria-hidden="true" />
                  部分客户端扫描失败
                </div>
                {errorEntries.map(([src, err]) => (
                  <p key={src} className="wrap-anywhere text-amber-900/90">
                    {harnessName(src)}：{err}
                  </p>
                ))}
              </div>
            )}

            {discovered === null ? (
              <p className="px-1 text-[11px] leading-4 text-muted-foreground">
                按需扫描已安装原生客户端记录的项目目录，不会在后台自动轮询。
              </p>
            ) : extraDiscovered && extraDiscovered.length > 0 ? (
              <div data-workspace-discovered="true" className="flex flex-col gap-0.5">
                {extraDiscovered.map((item) => {
                  const busy = openingPath === item.path;
                  const time = formatUnixTime(item.last_used);
                  return (
                    <button
                      key={item.path}
                      type="button"
                      data-workspace-path={item.path}
                      disabled={!!openingPath}
                      onClick={() => void openPath(item.path)}
                      className="flex w-full min-w-0 items-start gap-2 rounded-xl px-2.5 py-2 text-left transition-colors outline-none hover:bg-muted/80 focus-visible:ring-2 focus-visible:ring-ring"
                    >
                      <FolderSearch
                        className="mt-0.5 size-3.5 shrink-0 text-muted-foreground"
                        aria-hidden="true"
                      />
                      <span className="flex min-w-0 flex-1 flex-col gap-0.5">
                        <span className="flex min-w-0 items-center gap-1.5">
                          <span className="truncate text-[13px] font-medium">
                            {item.name || basenameOf(item.path) || item.path}
                          </span>
                          {time && (
                            <span className="ml-auto shrink-0 text-[11px] text-muted-foreground tabular-nums">
                              {time}
                            </span>
                          )}
                        </span>
                        <span
                          className="truncate font-mono text-[11px] text-muted-foreground"
                          title={item.path}
                        >
                          {item.path}
                        </span>
                      </span>
                      {busy && (
                        <LoaderCircle
                          className="mt-0.5 size-4 shrink-0 text-muted-foreground motion-safe:animate-spin"
                          aria-hidden="true"
                        />
                      )}
                    </button>
                  );
                })}
              </div>
            ) : (
              <p className="px-1 text-[11px] text-muted-foreground">未发现其他未列出的原生项目目录。</p>
            )}
          </div>
        </div>
      </PopoverContent>
    </Popover>
  );
}
