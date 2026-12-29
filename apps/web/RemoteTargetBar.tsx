import { useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertTriangle,
  ArrowRight,
  ChevronDown,
  ChevronRight,
  Folder,
  Globe,
  Laptop,
  LoaderCircle,
  Lock,
  PanelRight,
  RefreshCw,
  Shield,
  ShieldAlert,
  ShieldCheck,
  ShieldOff,
  SlidersHorizontal,
  SquareTerminal,
  Unlink2,
  UserRound,
} from 'lucide-react';
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from '@/components/ui/alert-dialog';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Checkbox } from '@/components/ui/checkbox';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover';
import {
  Select,
  SelectContent,
  SelectGroup,
  SelectItem,
  SelectLabel,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select';
import { cn } from '@/lib/utils';
import {
  availableModesForTarget,
  bindingAllowsNativeDev,
  bindingModeLabel,
  bindingStatusLabel,
  bindingSupportsNativeDev,
  controlModeHint,
  controlModeLabel,
  controlScopeLabel,
  defaultGoalFromPrompt,
  formatExpiryRemaining,
  fromBindingSpec,
  intendedAllowNativeDev,
  nextControlDraftMode,
  nextControlDraftTarget,
  supportsNativeDevOptIn,
  toBindingSpec,
  unsupportedModeReason,
  type BindingVerification,
  type ControlDraft,
  type ControlScope,
  type WebControlMode,
} from './control';
import { useFleet } from './fleet';
import {
  live,
  message,
  type Binding,
  type Catalog,
  type Device,
  type Job,
  type Session,
  type WorkspaceInfo,
  type WorkspaceList,
} from './types';
import { basenameOf } from './workspacePath';

const LOCAL_OPTION = '__local__';

function deviceTitle(device?: Device, fallback?: string) {
  if (!device) return fallback || '';
  return device.alias && device.alias !== device.name ? `${device.alias} (${device.name})` : device.name;
}

function modeIcon(mode: WebControlMode) {
  switch (mode) {
    case 'read-only':
      return Lock;
    case 'ask':
      return Shield;
    case 'server':
      return ShieldCheck;
    case 'yolo':
      return ShieldAlert;
  }
}

type Props = {
  session: Session;
  orchestratorCatalog?: Catalog;
  job?: Job;
  draft: ControlDraft;
  setDraft: (next: ControlDraft) => void;
  verification?: BindingVerification;
  revoking?: boolean;
  disabled: boolean;
  pendingApprovalsCount?: number;
  runningChildrenCount?: number;
  showDrawerTrigger?: boolean;
  onOpenPanel?: () => void;
  onRevoke?: () => void;
  onReauthorize?: (seed: Pick<ControlDraft, 'target' | 'workspace'>) => void;
  onRetryVerify?: () => void;
};

type TargetWorkspacePickerProps = {
  remote: Session['remote'];
  draft: ControlDraft;
  setDraft: (next: ControlDraft) => void;
  targetDevice?: Device;
  targetCatalog?: Catalog;
  targetOnline: boolean;
  disabled: boolean;
};

function TargetWorkspacePicker({
  remote,
  draft,
  setDraft,
  targetDevice,
  targetCatalog,
  targetOnline,
  disabled,
}: TargetWorkspacePickerProps) {
  const targetCaps = targetCatalog?.control_v1;
  const draftTarget = draft.target;
  const [wsOpen, setWsOpen] = useState(false);
  const [remoteWorkspaces, setRemoteWorkspaces] = useState<WorkspaceInfo[]>([]);
  const [loadingWs, setLoadingWs] = useState(false);
  const [wsError, setWsError] = useState('');
  const [customPath, setCustomPath] = useState('');
  const wsSeq = useRef({ seq: 0 });
  const draftRef = useRef(draft);
  const setDraftRef = useRef(setDraft);
  const targetCapsRef = useRef(targetCaps);
  const targetProjectRef = useRef(targetCatalog?.project);

  useEffect(() => {
    draftRef.current = draft;
    setDraftRef.current = setDraft;
    targetCapsRef.current = targetCaps;
    targetProjectRef.current = targetCatalog?.project;
  });

  function applyWorkspace(nextWorkspace: string) {
    const nextDraft = { ...draftRef.current, workspace: nextWorkspace };
    draftRef.current = nextDraft;
    setDraft(nextDraft);
  }

  // Fetch target workspaces when selecting a remote target in draft mode.
  useEffect(() => {
    const tracker = wsSeq.current;
    const seq = ++tracker.seq;
    if (!draftTarget || !targetOnline || !targetCaps?.enabled) {
      setRemoteWorkspaces([]);
      setWsError('');
      setLoadingWs(false);
      return () => {
        tracker.seq += 1;
      };
    }
    setLoadingWs(true);
    setWsError('');
    void remote
      .peer<WorkspaceList>(draftTarget, 'workspace.list', {})
      .then((res) => {
        if (seq !== tracker.seq) return;
        const list = res?.workspaces ?? [];
        setRemoteWorkspaces(list);
        const latestDraft = draftRef.current;
        if (latestDraft.target === draftTarget && !latestDraft.workspace) {
          const suggested =
            list[0]?.path ||
            targetCapsRef.current?.workspace_roots?.[0] ||
            targetProjectRef.current ||
            '';
          if (suggested) {
            const nextDraft = { ...latestDraft, workspace: suggested };
            draftRef.current = nextDraft;
            setDraftRef.current(nextDraft);
          }
        }
      })
      .catch((err) => {
        if (seq !== tracker.seq) return;
        setWsError(message(err));
        const latestDraft = draftRef.current;
        if (latestDraft.target === draftTarget && !latestDraft.workspace) {
          const fallback = targetCapsRef.current?.workspace_roots?.[0] || targetProjectRef.current || '';
          if (fallback) {
            const nextDraft = { ...latestDraft, workspace: fallback };
            draftRef.current = nextDraft;
            setDraftRef.current(nextDraft);
          }
        }
      })
      .finally(() => {
        if (seq === tracker.seq) setLoadingWs(false);
      });
    return () => {
      tracker.seq += 1;
    };
  }, [draftTarget, targetOnline, targetCaps?.enabled, remote]);

  const workspaceChoices = useMemo(() => {
    const byPath = new Map<string, WorkspaceInfo>();
    for (const item of remoteWorkspaces) {
      if (item.path) byPath.set(item.path, item);
    }
    for (const root of targetCaps?.workspace_roots ?? []) {
      if (root && !byPath.has(root)) {
        byPath.set(root, { path: root, name: basenameOf(root) || root });
      }
    }
    const defProject = targetCatalog?.project;
    if (defProject && !byPath.has(defProject)) {
      byPath.set(defProject, { path: defProject, name: basenameOf(defProject) || defProject });
    }
    if (draft.workspace && !byPath.has(draft.workspace)) {
      byPath.set(draft.workspace, {
        path: draft.workspace,
        name: basenameOf(draft.workspace) || draft.workspace,
      });
    }
    return [...byPath.values()];
  }, [remoteWorkspaces, targetCaps?.workspace_roots, targetCatalog?.project, draft.workspace]);

  function refreshTargetWorkspaces() {
    if (!draftTarget || !targetOnline || !targetCaps?.enabled) return;
    const tracker = wsSeq.current;
    const seq = ++tracker.seq;
    setLoadingWs(true);
    setWsError('');
    void remote
      .peer<WorkspaceList>(draftTarget, 'workspace.list', {})
      .then((res) => {
        if (seq !== tracker.seq) return;
        setRemoteWorkspaces(res?.workspaces ?? []);
      })
      .catch((err) => {
        if (seq !== tracker.seq) return;
        setWsError(message(err));
      })
      .finally(() => {
        if (seq === tracker.seq) setLoadingWs(false);
      });
  }

  return (
    <div className="flex min-w-0 items-center gap-1.5">
      <Label htmlFor="controlWorkspace" className="shrink-0 text-xs font-medium text-muted-foreground">
        工作区
      </Label>
      <Popover open={wsOpen} onOpenChange={setWsOpen}>
        <PopoverTrigger asChild>
          <Button
            id="controlWorkspace"
            type="button"
            variant="outline"
            size="sm"
            disabled={disabled || !targetOnline}
            data-value={draft.workspace}
            title={draft.workspace || '选择或输入目标工作区'}
            className="h-8 min-w-[9rem] max-w-[16rem] justify-between gap-1.5 rounded-xl bg-background px-2.5 font-mono text-xs font-normal"
          >
            <span className="flex min-w-0 items-center gap-1.5">
              <Folder className="size-3.5 shrink-0 text-muted-foreground" aria-hidden="true" />
              <span className="truncate">
                {draft.workspace ? basenameOf(draft.workspace) || draft.workspace : '选择工作区…'}
              </span>
            </span>
            <ChevronDown className="size-3.5 shrink-0 text-muted-foreground" aria-hidden="true" />
          </Button>
        </PopoverTrigger>
        <PopoverContent align="start" sideOffset={6} className="w-[min(23rem,calc(100vw-20px))] p-3">
          <div className="mb-2 flex items-center justify-between gap-2">
            <span className="text-xs font-semibold text-foreground">
              {targetDevice?.alias || draftTarget} · 目标工作区
            </span>
            <Button
              type="button"
              variant="ghost"
              size="icon-xs"
              aria-label="刷新目标工作区列表"
              disabled={loadingWs}
              onClick={refreshTargetWorkspaces}
            >
              <RefreshCw className={cn('size-3.5', loadingWs && 'motion-safe:animate-spin')} />
            </Button>
          </div>
          <div className="mb-2 flex items-center gap-1.5">
            <Input
              id="controlWorkspaceInput"
              aria-label="输入目标机工作区路径"
              placeholder="输入目标机路径（由目标机解析）…"
              value={customPath}
              onChange={(e) => setCustomPath(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter') {
                  e.preventDefault();
                  const trimmed = customPath.trim();
                  if (trimmed) {
                    applyWorkspace(trimmed);
                    setCustomPath('');
                    setWsOpen(false);
                  }
                }
              }}
              className="h-8 font-mono text-xs"
            />
            <Button
              type="button"
              size="sm"
              className="h-8 shrink-0 px-2.5 text-xs"
              disabled={!customPath.trim()}
              onClick={() => {
                const trimmed = customPath.trim();
                if (!trimmed) return;
                applyWorkspace(trimmed);
                setCustomPath('');
                setWsOpen(false);
              }}
            >
              采用
            </Button>
          </div>
          {wsError && (
            <p role="alert" className="mb-2 text-[11px] wrap-anywhere text-destructive">
              工作区列表读取失败：{wsError}（仍可手动输入路径交由目标机解析）
            </p>
          )}
          <div className="flex max-h-52 flex-col gap-0.5 overflow-y-auto">
            {loadingWs && !workspaceChoices.length && (
              <div className="flex items-center gap-1.5 py-3 text-xs text-muted-foreground">
                <LoaderCircle className="size-3.5 motion-safe:animate-spin" />
                <span>正在获取目标工作区…</span>
              </div>
            )}
            {workspaceChoices.map((item) => {
              const selected = item.path === draft.workspace;
              return (
                <button
                  key={item.path}
                  type="button"
                  data-target-workspace={item.path}
                  onClick={() => {
                    applyWorkspace(item.path);
                    setWsOpen(false);
                  }}
                  className={cn(
                    'flex w-full min-w-0 flex-col items-start rounded-xl px-2.5 py-1.5 text-left transition-colors',
                    selected ? 'bg-secondary/85 text-foreground' : 'hover:bg-muted/80',
                  )}
                >
                  <span className="truncate text-xs font-medium">
                    {item.name || basenameOf(item.path) || item.path}
                  </span>
                  <span className="w-full truncate font-mono text-[11px] text-muted-foreground">
                    {item.path}
                  </span>
                </button>
              );
            })}
            {!loadingWs && !workspaceChoices.length && (
              <p className="py-2 text-xs text-muted-foreground">
                暂无预设工作区，请在上方输入目标机目录路径。
              </p>
            )}
          </div>
        </PopoverContent>
      </Popover>
    </div>
  );
}

export function RemoteTargetBar({
  session,
  orchestratorCatalog,
  job,
  draft,
  setDraft,
  verification,
  revoking = false,
  disabled,
  pendingApprovalsCount = 0,
  runningChildrenCount = 0,
  showDrawerTrigger = false,
  onOpenPanel,
  onRevoke,
  onReauthorize,
  onRetryVerify,
}: Props) {
  const { remote, target: orchestrator } = session;
  const fleet = useFleet();
  const [advancedOpen, setAdvancedOpen] = useState(false);
  const [revokeDialogOpen, setRevokeDialogOpen] = useState(false);

  const boundSnapshot = job?.remote_target;
  const liveBinding = verification?.binding ?? boundSnapshot;
  const bound = Boolean(boundSnapshot);
  const orchestratorDevice = fleet.devices.find((d) => d.name === orchestrator);
  const strictSupported = orchestratorCatalog?.control_v1?.strict_remote === true;
  const claudePrompting = orchestratorCatalog?.agents?.claude?.permission_prompt === true;

  const peerDevices = useMemo(
    () => fleet.devices.filter((d) => d.name !== orchestrator),
    [fleet.devices, orchestrator],
  );
  const enabledTargets = useMemo(
    () => peerDevices.filter((d) => d.online && fleet.catalog(d.name)?.control_v1?.enabled === true),
    [peerDevices, fleet],
  );
  const unavailableTargets = useMemo(
    () => peerDevices.filter((d) => !d.online || fleet.catalog(d.name)?.control_v1?.enabled !== true),
    [peerDevices, fleet],
  );

  const selectedTargetName = bound ? (liveBinding?.target ?? '') : draft.target;
  const selectedTargetDevice = fleet.devices.find((d) => d.name === selectedTargetName);
  const selectedTargetCatalog = selectedTargetName ? fleet.catalog(selectedTargetName) : undefined;
  const targetCaps = selectedTargetCatalog?.control_v1;
  const targetOnline = fleet.connected && Boolean(selectedTargetDevice?.online);

  // Render locked persistent binding banner when viewing a bound conversation.
  if (bound && liveBinding) {
    const { mode } = fromBindingSpec(liveBinding);
    const isYolo = mode === 'yolo';
    const isServer = mode === 'server';
    const supportsNativeDev = bindingSupportsNativeDev(liveBinding);
    const nativeDevActive = bindingAllowsNativeDev(liveBinding);
    const ModeIcon = modeIcon(mode);
    const status = verification?.status ?? 'verifying';
    const isValid = status === 'valid';
    const isInvalid = status === 'invalid' || status === 'revoked';
    const isUnconfirmedRevoke = status === 'revoke_unconfirmed';
    const isOffline = status === 'offline' || !targetOnline;
    const expiryText = formatExpiryRemaining(liveBinding.expires_at);
    const reviewModel = targetCaps?.review_v1?.model;
    const sharedOwner = job?.owner && job.owner !== remote.cfg.name ? job.owner : '';

    return (
      <div
        id="remoteBindingBar"
        data-binding-id={liveBinding.binding_id}
        data-binding-status={status}
        data-binding-mode={liveBinding.control_mode}
        data-binding-reviewer={liveBinding.reviewer}
        data-binding-native-dev={supportsNativeDev ? (nativeDevActive ? 'true' : 'false') : undefined}
        className={cn(
          'flex min-w-0 flex-col gap-1.5 rounded-2xl border px-3 py-2 text-xs',
          isYolo && isValid
            ? 'border-destructive/45 bg-destructive/8 text-foreground'
            : isInvalid || isUnconfirmedRevoke
              ? 'border-amber-600/35 bg-amber-50/80 text-foreground'
              : nativeDevActive && isValid
                ? 'border-amber-600/35 bg-amber-50/55 text-foreground'
                : 'border-accent-foreground/25 bg-secondary/50 text-foreground',
        )}
      >
        <div className="flex min-w-0 flex-wrap items-center gap-1.5">
          <span className="inline-flex min-w-0 max-w-full items-center gap-1 font-medium text-foreground">
            <Laptop className="size-3.5 shrink-0 text-accent-foreground" aria-hidden="true" />
            <span className="truncate">{orchestratorDevice?.alias || orchestrator}</span>
            <ArrowRight className="size-3 shrink-0 text-muted-foreground" aria-hidden="true" />
            <span
              className="truncate font-semibold"
              title={deviceTitle(selectedTargetDevice, liveBinding.target)}
            >
              {selectedTargetDevice?.alias || liveBinding.target}
            </span>
          </span>

          <span
            title={liveBinding.workspace}
            className="inline-flex min-w-0 max-w-[14rem] items-center gap-1 rounded-full border border-border/80 bg-background/85 px-2 py-0.5 font-mono text-[11px] text-foreground"
          >
            <Folder className="size-3 shrink-0 text-muted-foreground" aria-hidden="true" />
            <span className="truncate">
              {basenameOf(liveBinding.workspace) || liveBinding.workspace}
            </span>
          </span>

          <Badge
            data-binding-mode-badge={mode}
            variant={isYolo ? 'destructive' : 'secondary'}
            className={cn(
              'h-5 gap-1 rounded-full px-2 text-[11px] font-semibold',
              isYolo && 'bg-destructive text-white',
              isServer && 'bg-primary/12 text-primary',
            )}
          >
            <ModeIcon className="size-3 shrink-0" aria-hidden="true" />
            <span>{bindingModeLabel(liveBinding)}</span>
            {isYolo && liveBinding.system_user && (
              <span className="font-mono font-normal opacity-95">· {liveBinding.system_user}</span>
            )}
            {isServer && reviewModel && (
              <span className="hidden max-w-28 truncate font-normal sm:inline">· {reviewModel}</span>
            )}
          </Badge>

          <Badge
            variant="outline"
            className={cn(
              'h-5 gap-1 rounded-full px-2 text-[11px]',
              status === 'valid' && 'bg-secondary text-secondary-foreground',
              (status === 'invalid' || status === 'revoked') &&
                'border-destructive/30 bg-destructive/10 text-destructive',
              (status === 'offline' || status === 'revoke_unconfirmed') &&
                'border-amber-600/35 bg-amber-500/15 text-amber-900',
            )}
          >
            {status === 'verifying' && (
              <LoaderCircle className="size-3 motion-safe:animate-spin" aria-hidden="true" />
            )}
            {bindingStatusLabel(status)}
          </Badge>

          {liveBinding.control_mode === 'workspace' && liveBinding.workspace_exec === true && (
            <Badge
              data-workspace-exec-badge="true"
              variant="outline"
              className="h-5 gap-1 rounded-full border-border/80 bg-background/80 px-2 text-[11px] font-normal text-foreground"
            >
              <SquareTerminal className="size-3 shrink-0 text-accent-foreground" aria-hidden="true" />
              <span>工作区命令</span>
            </Badge>
          )}

          {supportsNativeDev && (
            <Badge
              data-native-dev-badge={nativeDevActive ? 'true' : 'false'}
              variant="outline"
              className={cn(
                'h-5 gap-1 rounded-full px-2 text-[11px]',
                nativeDevActive
                  ? 'border-amber-600/40 bg-amber-500/15 font-medium text-amber-950'
                  : 'border-border/80 bg-background/80 font-normal text-muted-foreground',
              )}
            >
              {nativeDevActive && <AlertTriangle className="size-3 shrink-0" aria-hidden="true" />}
              <span>{nativeDevActive ? '原生 Codex 开发' : '仅只读 Codex'}</span>
            </Badge>
          )}

          <span className="hidden items-center gap-1 text-[11px] text-muted-foreground sm:inline-flex">
            <Lock className="size-3 shrink-0" aria-hidden="true" />
            严格远程 · {controlScopeLabel(liveBinding.control_mode)}
            {expiryText && isValid ? ` · ${expiryText}` : ''}
          </span>

          {sharedOwner && (
            <span
              data-shared-owner={sharedOwner}
              className="inline-flex items-center gap-1 rounded-full bg-background/80 px-2 py-0.5 text-[11px] text-muted-foreground ring-1 ring-border/70"
            >
              <UserRound className="size-3 shrink-0" aria-hidden="true" />
              发起账号 {sharedOwner} · 共同管理
            </span>
          )}

          <div className="ml-auto flex shrink-0 items-center gap-1.5">
            {showDrawerTrigger && onOpenPanel && (
              <Button
                type="button"
                id="openControlDrawer"
                variant={pendingApprovalsCount > 0 ? 'default' : 'outline'}
                size="xs"
                className={cn(
                  'h-7 gap-1 rounded-lg px-2 text-xs',
                  pendingApprovalsCount > 0 && 'bg-amber-600 text-white hover:bg-amber-700',
                )}
                onClick={onOpenPanel}
              >
                <PanelRight className="size-3.5" aria-hidden="true" />
                <span>联动面板</span>
                {pendingApprovalsCount > 0 ? (
                  <span className="rounded-full bg-white/25 px-1.5 text-[10px] font-semibold tabular-nums">
                    待审 {pendingApprovalsCount}
                  </span>
                ) : (
                  runningChildrenCount > 0 && (
                    <span className="rounded-full bg-secondary px-1.5 text-[10px] font-medium text-accent-foreground tabular-nums">
                      {runningChildrenCount}
                    </span>
                  )
                )}
              </Button>
            )}

            {(isInvalid || isUnconfirmedRevoke) && onRetryVerify && targetOnline && (
              <Button
                type="button"
                variant="outline"
                size="xs"
                className="h-7 gap-1 rounded-lg px-2 text-xs"
                onClick={onRetryVerify}
              >
                <RefreshCw className="size-3" aria-hidden="true" />
                重新核对
              </Button>
            )}

            {isInvalid && onReauthorize && (
              <Button
                type="button"
                id="reauthorizeBinding"
                variant="default"
                size="xs"
                className="h-7 rounded-lg px-2.5 text-xs"
                onClick={() =>
                  onReauthorize({ target: liveBinding.target, workspace: liveBinding.workspace })
                }
              >
                重新授权
              </Button>
            )}

            {status !== 'revoked' && onRevoke && (
              <Button
                type="button"
                id="revokeBinding"
                variant="outline"
                size="xs"
                disabled={revoking}
                className="h-7 gap-1 rounded-lg border-destructive/30 px-2 text-xs text-destructive hover:bg-destructive/10 hover:text-destructive"
                onClick={() => setRevokeDialogOpen(true)}
              >
                {revoking ? (
                  <LoaderCircle className="size-3 motion-safe:animate-spin" aria-hidden="true" />
                ) : (
                  <Unlink2 className="size-3" aria-hidden="true" />
                )}
                <span>{isUnconfirmedRevoke ? '重试解除' : '解除绑定'}</span>
              </Button>
            )}
          </div>
        </div>

        {isYolo && isValid && (
          <p
            data-yolo-banner="true"
            className="flex min-w-0 items-center gap-1.5 text-[11px] font-medium text-destructive"
          >
            <AlertTriangle className="size-3.5 shrink-0" aria-hidden="true" />
            <span className="min-w-0 wrap-anywhere">
              YOLO 已生效：目标机 {selectedTargetDevice?.alias || liveBinding.target} 以系统用户{' '}
              <code className="font-mono">{liveBinding.system_user || '当前用户'}</code>{' '}
              直接操作且跳过全部 Hub 审批；调度机仍保持严格远程。
            </span>
          </p>
        )}

        {nativeDevActive && isValid && (
          <p
            data-native-dev-banner="true"
            className="flex min-w-0 items-start gap-1.5 text-[11px] text-amber-950"
          >
            <AlertTriangle className="mt-0.5 size-3.5 shrink-0 text-amber-700" aria-hidden="true" />
            <span className="min-w-0 wrap-anywhere">
              已开启原生 Codex 开发：Codex 在目标机{' '}
              <code className="font-mono">workspace-write / on-request</code>{' '}
              沙箱内可自主修改文件并执行命令，不经逐次 Hub 审批（超出沙箱的额外原生请求交由
              {isServer ? '代审服务' : '本人审批'}
              ，整轮权限始终交本人手动确认）；Hub 直接写入与命令仍按「{bindingModeLabel(liveBinding)}
              」审批。
            </span>
          </p>
        )}

        {verification?.reason && status !== 'valid' && (
          <p
            role="status"
            data-binding-reason="true"
            className={cn(
              'flex min-w-0 items-start gap-1.5 text-[11px]',
              isUnconfirmedRevoke || isOffline ? 'text-amber-900' : 'text-destructive',
            )}
          >
            <AlertTriangle className="mt-0.5 size-3.5 shrink-0" aria-hidden="true" />
            <span className="min-w-0 wrap-anywhere">{verification.reason}</span>
          </p>
        )}

        {job && live(job) && (
          <p className="text-[11px] text-muted-foreground">
            运行中已锁定操控目标与模式；如需更换设备、工作区或权限模式，请先解除当前绑定或新建任务。
          </p>
        )}

        <RevokeBindingDialog
          open={revokeDialogOpen}
          onOpenChange={setRevokeDialogOpen}
          binding={liveBinding}
          targetLabel={deviceTitle(selectedTargetDevice, liveBinding.target)}
          targetOnline={targetOnline}
          busy={revoking}
          onConfirm={() => {
            setRevokeDialogOpen(false);
            onRevoke?.();
          }}
        />
      </div>
    );
  }

  // Configurable fresh draft bar for Claude.
  const targetSelected = Boolean(draft.target);
  const modes = availableModesForTarget(targetCaps);
  // Preserve the user's explicit selection without silently downgrading modes.
  const currentMode: WebControlMode = draft.mode;
  const unsupportedMode = targetSelected ? unsupportedModeReason(currentMode, targetCaps) : '';
  const showScopeChoice = supportsNativeDevOptIn(currentMode);
  const nativeDevEnabled = intendedAllowNativeDev(draft);
  const workspaceExecBlocked =
    showScopeChoice && draft.scope === 'workspace' && targetCaps?.workspace_exec === false;
  const reviewInfo = targetCaps?.review_v1;
  const TargetModeIcon = modeIcon(currentMode);

  return (
    <section
      id="remoteControlConfig"
      aria-label="跨设备控制设置"
      className="flex min-w-0 flex-col gap-2 rounded-2xl border border-border/70 bg-muted/30 px-3 py-2 text-xs"
    >
      <div className="flex min-w-0 flex-wrap items-center gap-2">
        <div className="flex min-w-0 flex-1 flex-wrap items-center gap-2">
          <div className="flex min-w-0 items-center gap-1.5">
            <Label
              htmlFor="controlTarget"
              className="shrink-0 text-xs font-medium text-muted-foreground"
            >
              操控目标
            </Label>
            <Select
              value={draft.target || LOCAL_OPTION}
              disabled={disabled}
              onValueChange={(value) => {
                if (value === LOCAL_OPTION) {
                  setDraft(nextControlDraftTarget(draft, ''));
                  setAdvancedOpen(false);
                  return;
                }
                const nextCaps = fleet.catalog(value)?.control_v1;
                const nextProject = fleet.catalog(value)?.project;
                const nextWs = nextCaps?.workspace_roots?.[0] || nextProject || '';
                setDraft(nextControlDraftTarget(draft, value, nextWs));
              }}
            >
              <SelectTrigger
                id="controlTarget"
                data-value={draft.target}
                aria-label="选择操控目标设备"
                className="h-8 min-w-[9.5rem] max-w-[15rem] rounded-xl bg-background text-xs"
              >
                <SelectValue placeholder="本机（单机模式）" />
              </SelectTrigger>
              <SelectContent
                position="popper"
                align="start"
                className="max-w-[min(22rem,calc(100vw-20px))]"
              >
                <SelectGroup>
                  <SelectItem value={LOCAL_OPTION} data-value="">
                    本机（单机模式）
                  </SelectItem>
                </SelectGroup>
                {enabledTargets.length > 0 && (
                  <SelectGroup>
                    <SelectLabel>可直控目标设备</SelectLabel>
                    {enabledTargets.map((device) => {
                      const caps = fleet.catalog(device.name)?.control_v1;
                      return (
                        <SelectItem key={device.name} value={device.name} data-value={device.name}>
                          <span className="flex min-w-0 items-center gap-1.5">
                            <span className="size-1.5 shrink-0 rounded-full bg-primary" />
                            <span className="truncate font-medium">{deviceTitle(device)}</span>
                            {caps?.system_user && (
                              <span className="shrink-0 font-mono text-[11px] text-muted-foreground">
                                {caps.system_user}
                              </span>
                            )}
                          </span>
                        </SelectItem>
                      );
                    })}
                  </SelectGroup>
                )}
                {unavailableTargets.length > 0 && (
                  <SelectGroup>
                    <SelectLabel>暂不可直控</SelectLabel>
                    {unavailableTargets.map((device) => (
                      <SelectItem
                        key={device.name}
                        value={device.name}
                        data-value={device.name}
                        disabled
                      >
                        <span className="flex min-w-0 items-center gap-1.5 text-muted-foreground">
                          <span className="truncate">{deviceTitle(device)}</span>
                          <span className="shrink-0 text-[11px]">
                            {!device.online ? '离线' : '未开启直控'}
                          </span>
                        </span>
                      </SelectItem>
                    ))}
                  </SelectGroup>
                )}
              </SelectContent>
            </Select>
          </div>

          {targetSelected && (
            <>
              <TargetWorkspacePicker
                key={draft.target}
                remote={remote}
                draft={draft}
                setDraft={setDraft}
                targetDevice={selectedTargetDevice}
                targetCatalog={selectedTargetCatalog}
                targetOnline={targetOnline}
                disabled={disabled}
              />

              <div className="flex min-w-0 items-center gap-1.5">
                <Label
                  htmlFor="controlMode"
                  className="shrink-0 text-xs font-medium text-muted-foreground"
                >
                  执行模式
                </Label>
                <Select
                  value={modes.includes(currentMode) ? currentMode : ''}
                  disabled={disabled || !targetOnline}
                  onValueChange={(value) => {
                    setDraft(nextControlDraftMode(draft, value as WebControlMode));
                  }}
                >
                  <SelectTrigger
                    id="controlMode"
                    data-value={currentMode}
                    aria-label="选择执行模式"
                    className={cn(
                      'h-8 min-w-[7.5rem] rounded-xl bg-background text-xs font-medium',
                      currentMode === 'yolo' && 'border-destructive/50 text-destructive',
                    )}
                  >
                    <span className="flex items-center gap-1.5">
                      <TargetModeIcon className="size-3.5 shrink-0" aria-hidden="true" />
                      <span>{controlModeLabel(currentMode)}</span>
                    </span>
                  </SelectTrigger>
                  <SelectContent
                    position="popper"
                    align="start"
                    className="w-[21rem] max-w-[calc(100vw-20px)]"
                  >
                    <SelectGroup>
                      <SelectLabel>目标机执行模式</SelectLabel>
                      {modes.map((m) => {
                        const Icon = modeIcon(m);
                        return (
                          <SelectItem key={m} value={m} data-value={m} className="py-2">
                            <Icon
                              className={cn(
                                'size-4 shrink-0',
                                m === 'yolo' ? 'text-destructive' : 'text-accent-foreground',
                              )}
                              aria-hidden="true"
                            />
                            <span className="flex min-w-0 flex-col gap-0.5">
                              <span className="font-medium">
                                {controlModeLabel(m)}
                                {m === 'server' && reviewInfo?.model ? ` · ${reviewInfo.model}` : ''}
                                {m === 'yolo' && targetCaps?.system_user
                                  ? ` · ${targetCaps.system_user}`
                                  : ''}
                              </span>
                              <span className="text-[11px] leading-4 text-muted-foreground">
                                {controlModeHint(m)}
                              </span>
                            </span>
                          </SelectItem>
                        );
                      })}
                    </SelectGroup>
                  </SelectContent>
                </Select>
              </div>
            </>
          )}
        </div>

        {targetSelected && (
          <Button
            type="button"
            id="controlAdvancedToggle"
            variant="ghost"
            size="xs"
            aria-expanded={advancedOpen}
            className="h-7 shrink-0 gap-1 rounded-lg px-2 text-xs text-muted-foreground hover:text-foreground"
            onClick={() => setAdvancedOpen((v) => !v)}
          >
            {advancedOpen ? (
              <ChevronDown className="size-3.5" aria-hidden="true" />
            ) : (
              <ChevronRight className="size-3.5" aria-hidden="true" />
            )}
            <SlidersHorizontal className="size-3" aria-hidden="true" />
            高级设置
          </Button>
        )}
      </div>

      {targetSelected && !strictSupported && (
        <div
          role="alert"
          data-strict-remote-error="true"
          className="flex items-start gap-1.5 rounded-xl border border-destructive/30 bg-destructive/8 px-2.5 py-2 text-xs text-destructive"
        >
          <ShieldOff className="mt-0.5 size-3.5 shrink-0" aria-hidden="true" />
          <span>
            调度机 {orchestratorDevice?.alias || orchestrator} 暂不支持严格远程模式（需升级或检查 Claude
            CLI 能力），无法启动跨设备控制，禁止退回普通启动。
          </span>
        </div>
      )}

      {targetSelected && unsupportedMode && (
        <div
          role="alert"
          data-unsupported-mode-error="true"
          className="flex items-start gap-1.5 rounded-xl border border-destructive/30 bg-destructive/8 px-2.5 py-2 text-xs text-destructive"
        >
          <AlertTriangle className="mt-0.5 size-3.5 shrink-0" aria-hidden="true" />
          <span>{unsupportedMode}</span>
        </div>
      )}

      {targetSelected && currentMode === 'yolo' && !unsupportedMode && (
        <div
          data-yolo-preview="true"
          className="flex items-start gap-1.5 rounded-xl border border-destructive/35 bg-destructive/8 px-2.5 py-1.5 text-[11px] text-destructive"
        >
          <ShieldAlert className="mt-0.5 size-3.5 shrink-0" aria-hidden="true" />
          <span>
            已选 YOLO：将在 {selectedTargetDevice?.alias || draft.target} 以系统用户{' '}
            <code className="font-mono font-semibold">{targetCaps?.system_user || '当前用户'}</code>{' '}
            直接执行并跳过全部 Hub 审批，发送前将弹出确认。
          </span>
        </div>
      )}

      {targetSelected && currentMode === 'server' && reviewInfo && !unsupportedMode && (
        <div
          data-server-review-preview="true"
          className="flex items-start gap-1.5 rounded-xl border border-primary/25 bg-background/80 px-2.5 py-1.5 text-[11px] text-foreground/90"
        >
          <Globe className="mt-0.5 size-3.5 shrink-0 text-accent-foreground" aria-hidden="true" />
          <span>
            代审模型：<span className="font-mono font-medium">{reviewInfo.model}</span>（提供方{' '}
            <span className="font-mono">{reviewInfo.provider}</span>
            ），仅共享任务目标、范围与最小操作片段；敏感或超限材料自动转人工。
          </span>
        </div>
      )}

      {targetSelected && showScopeChoice && !unsupportedMode && (
        <div
          id="controlNativeDevOption"
          data-native-dev-enabled={nativeDevEnabled ? 'true' : 'false'}
          className={cn(
            'flex min-w-0 flex-col gap-1 rounded-xl border px-2.5 py-2 text-[11px]',
            nativeDevEnabled
              ? 'border-amber-600/40 bg-amber-50/85 text-amber-950'
              : 'border-border/75 bg-background/75 text-foreground/90',
          )}
        >
          <div className="flex min-w-0 flex-wrap items-center justify-between gap-1.5">
            <label
              htmlFor="controlAllowNativeDev"
              className="flex min-w-0 cursor-pointer items-center gap-2 font-medium text-foreground"
            >
              <Checkbox
                id="controlAllowNativeDev"
                checked={nativeDevEnabled}
                disabled={disabled || !targetOnline}
                onCheckedChange={(checked) => setDraft({ ...draft, allowNativeDev: checked === true })}
              />
              <span className="min-w-0 wrap-anywhere">允许原生 Codex 开发</span>
            </label>
            <Badge
              variant="outline"
              className={cn(
                'h-5 shrink-0 rounded-full px-2 text-[10px] font-medium',
                nativeDevEnabled
                  ? 'border-amber-600/40 bg-amber-500/15 text-amber-950'
                  : 'border-border/80 bg-muted/60 text-muted-foreground',
              )}
            >
              {nativeDevEnabled ? '沙箱内免逐次 Hub 审批' : '默认关闭 · 仅只读 Codex'}
            </Badge>
          </div>
          <p
            data-native-dev-disclosure="true"
            className={cn(
              'min-w-0 leading-4 wrap-anywhere',
              nativeDevEnabled ? 'text-amber-950' : 'text-muted-foreground',
            )}
          >
            {nativeDevEnabled ? (
              <>
                仅对本次绑定生效（不写入草稿）：Codex 将在目标机{' '}
                <code className="font-mono">workspace-write / on-request</code>{' '}
                沙箱内自主修改文件并执行命令，<strong>不经过逐次 Hub 审批</strong>
                ；超出沙箱的额外原生请求交由
                {currentMode === 'server' ? '代审服务（敏感/超限转人工）' : '本人审批'}
                ，整轮权限始终交本人手动确认。Hub 直接写入与命令仍按「
                {controlModeLabel(currentMode)}」审批。
              </>
            ) : (
              <>
                默认仅允许经{currentMode === 'server' ? '代审或本人审批' : '本人审批'}的 Hub
                直接写入与只读 Codex（如只读 Review），不开放原生 Codex 开发。
              </>
            )}
          </p>
        </div>
      )}

      {targetSelected && workspaceExecBlocked && (
        <p className="text-[11px] text-muted-foreground">
          当前目标机无法对工作区命令做子进程隔离，Hub 工作区直接工具仅开放受限文件与只读 Git 工具；如需
          Hub 直接执行命令请在「高级设置」选用跨目录访问。
        </p>
      )}

      {targetSelected &&
        showScopeChoice &&
        draft.scope === 'workspace' &&
        targetCaps?.workspace_exec === true && (
          <p
            data-workspace-exec-enabled="true"
            className="flex items-center gap-1.5 text-[11px] text-muted-foreground"
          >
            <SquareTerminal className="size-3.5 shrink-0 text-accent-foreground" aria-hidden="true" />
            <span>
              目标机已开启工作区命令：Hub 直接读写、删除、移动与工作区命令（含交互输入）均按「
              {controlModeLabel(currentMode)}」执行。
            </span>
          </p>
        )}

      {targetSelected && advancedOpen && (
        <div
          id="controlAdvancedPanel"
          className="grid gap-2.5 rounded-xl border border-border/80 bg-background/90 p-3 text-xs"
        >
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div>
              <p className="font-medium text-foreground">严格远程（必选）</p>
              <p className="text-[11px] text-muted-foreground">
                固定中转、设备 ID、工作区与绑定；禁用调度机本机文件、Shell、本机附件与 @直达派单。
              </p>
            </div>
            <Badge
              variant={strictSupported ? 'secondary' : 'destructive'}
              className="rounded-full text-[11px]"
            >
              {strictSupported ? '已锁定开启' : '调度机不支持'}
            </Badge>
          </div>

          {showScopeChoice && (
            <div className="flex flex-col gap-1.5 border-t border-border/60 pt-2">
              <Label className="text-xs font-medium text-foreground">目标机访问范围</Label>
              <div role="radiogroup" aria-label="目标机访问范围" className="grid gap-1.5 sm:grid-cols-2">
                {(
                  [
                    [
                      'workspace',
                      '仅限工作区（默认）',
                      targetCaps?.workspace_exec === false
                        ? 'Hub 直接工具限定在所选真实目录；开放受限文件与 Git，停用 Hub 通用命令'
                        : 'Hub 直接读写与执行限定在所选真实目录内',
                    ],
                    ['full', '跨目录访问', 'Hub 直接跨目录读取免审，Hub 直接写入与命令仍按当前模式审批'],
                  ] as [ControlScope, string, string][]
                ).map(([value, title, desc]) => {
                  const checked = draft.scope === value;
                  return (
                    <button
                      key={value}
                      type="button"
                      role="radio"
                      aria-checked={checked}
                      data-scope-option={value}
                      disabled={disabled}
                      onClick={() => setDraft({ ...draft, scope: value })}
                      className={cn(
                        'flex flex-col items-start gap-0.5 rounded-xl border px-2.5 py-2 text-left transition-colors',
                        checked
                          ? 'border-primary bg-secondary/75 text-foreground'
                          : 'border-border/80 bg-background text-muted-foreground hover:bg-muted/50',
                      )}
                    >
                      <span className="font-medium text-foreground">{title}</span>
                      <span className="text-[11px] leading-4 text-muted-foreground">{desc}</span>
                    </button>
                  );
                })}
              </div>
            </div>
          )}

          <div className="flex flex-col gap-1 border-t border-border/60 pt-2">
            <Label htmlFor="controlGoal" className="text-xs font-medium text-foreground">
              任务目标摘要（可选）
            </Label>
            <Input
              id="controlGoal"
              maxLength={200}
              disabled={disabled}
              placeholder="留空则自动取首句内容；选择「替我审批」时将提供给代审模型"
              value={draft.goal}
              onChange={(e) => setDraft({ ...draft, goal: e.target.value })}
              className="h-8 bg-background text-xs"
            />
          </div>

          <div className="space-y-1 border-t border-border/60 pt-2 text-[11px] leading-4 text-muted-foreground">
            <p className="font-medium text-foreground">权限边界说明</p>
            <p>
              · 调度机 Claude：仅开放本次绑定的远程工具。
              {claudePrompting && (
                <Badge variant="outline" className="ml-1.5 h-4 px-1.5 text-[10px] text-amber-800">
                  调度机需确认
                </Badge>
              )}
            </p>
            <p>
              · 目标机 Hub 直接操作：按上方「{controlModeLabel(currentMode)}」执行与审批（仅作用于 Hub
              直接读写与命令）。
            </p>
            <p>
              {currentMode === 'read-only'
                ? '· 原生 Codex：仅限只读 Review，不开放原生开发。'
                : currentMode === 'yolo'
                  ? '· 原生 Agent：一键 Review 始终独立只读；其他原生子任务按 YOLO 权限执行。'
                  : nativeDevEnabled
                    ? `· 原生 Codex：已开启开发，workspace-write / on-request 沙箱内可自主修改文件并执行命令且不经逐次 Hub 审批；额外原生请求交由${currentMode === 'server' ? '代审服务' : '本人审批'}，整轮权限始终交本人手动确认；一键 Review 仍独立只读。`
                    : '· 原生 Codex：默认仅允许只读 Codex（如一键 Review），未开放原生 Codex 开发。'}
            </p>
          </div>
        </div>
      )}
    </section>
  );
}

type ConfirmProps = {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  draft: ControlDraft;
  prompt: string;
  targetDevice?: Device;
  targetCatalog?: Catalog;
  onConfirm: () => void;
};

type ConfirmDetailsProps = {
  draft: ControlDraft;
  prompt: string;
  targetDevice?: Device;
  targetCatalog?: Catalog;
  ackYolo?: boolean;
  onAckYoloChange?: (checked: boolean) => void;
};

export function modeConfirmTitle(draft: Pick<ControlDraft, 'mode' | 'scope' | 'allowNativeDev'>) {
  if (draft.mode === 'yolo') return '确认启用 YOLO 模式';
  if (draft.mode === 'server') return '确认启用「替我审批」';
  if (draft.scope === 'full') return '确认启用跨目录访问';
  if (intendedAllowNativeDev(draft)) return '确认开启原生 Codex 开发';
  return '确认跨设备控制设置';
}

export function ModeConfirmDetails({
  draft,
  prompt,
  targetDevice,
  targetCatalog,
  ackYolo = false,
  onAckYoloChange,
}: ConfirmDetailsProps) {
  const caps = targetCatalog?.control_v1;
  const review = caps?.review_v1;
  const targetLabel = deviceTitle(targetDevice, draft.target);
  const effectiveGoal = defaultGoalFromPrompt(prompt, draft.goal);

  const isYolo = draft.mode === 'yolo';
  const isServer = draft.mode === 'server';
  const isFullScope = !isYolo && draft.scope === 'full';
  const isNativeDev = intendedAllowNativeDev(draft);
  const actualControlMode = toBindingSpec(draft.mode, draft.scope).control_mode;
  const scopeLabel = controlScopeLabel(actualControlMode);

  return (
    <div className="min-h-0 min-w-0 w-full flex-auto space-y-2.5 overflow-y-auto overscroll-contain text-left text-xs leading-5 wrap-anywhere text-muted-foreground">
      <div className="min-w-0 rounded-xl border border-border/80 bg-muted/40 p-2.5 text-foreground">
        <div className="grid grid-cols-[5rem_minmax(0,1fr)] gap-x-2 gap-y-1">
          <span className="text-muted-foreground">目标设备</span>
          <span className="min-w-0 font-medium wrap-anywhere">{targetLabel}</span>
          {isYolo && (
            <>
              <span className="text-muted-foreground">系统用户</span>
              <code className="min-w-0 font-mono font-semibold wrap-anywhere text-destructive">
                {caps?.system_user || '当前系统用户'}
              </code>
            </>
          )}
          <span className="text-muted-foreground">{isYolo ? '初始目录' : '目标工作区'}</span>
          <code className="min-w-0 font-mono wrap-anywhere">{draft.workspace}</code>
          <span className="text-muted-foreground">访问范围</span>
          <span
            data-confirm-scope={actualControlMode}
            className={cn(
              'min-w-0 font-medium wrap-anywhere',
              (isYolo || isFullScope) && 'text-destructive',
            )}
          >
            {scopeLabel}
          </span>
          {!isYolo && (
            <>
              <span className="text-muted-foreground">原生 Codex</span>
              <span
                data-confirm-native-dev={isNativeDev ? 'true' : 'false'}
                className={cn(
                  'min-w-0 font-medium wrap-anywhere',
                  isNativeDev ? 'text-amber-800' : 'text-foreground',
                )}
              >
                {isNativeDev
                  ? '已开启开发（workspace-write / on-request 沙箱内自主读写与执行）'
                  : '仅只读（默认关闭开发）'}
              </span>
            </>
          )}
          <span className="text-muted-foreground">任务目标</span>
          <span className="min-w-0 wrap-anywhere">{effectiveGoal}</span>
          {isServer && review && (
            <>
              <span className="text-muted-foreground">代审模型</span>
              <span className="min-w-0 font-mono wrap-anywhere">
                {review.model}（{review.provider}）
              </span>
              <span className="text-muted-foreground">配置指纹</span>
              <code className="min-w-0 font-mono text-[11px] wrap-anywhere">
                {review.fingerprint.slice(0, 16)}
              </code>
            </>
          )}
        </div>
      </div>

      {isYolo ? (
        <>
          <p className="text-destructive">
            YOLO 模式将继承目标机系统用户的全部目录、命令和网络权限，跳过全部 Hub 审批且不经过 Go
            代审。工作区仅作为初始目录，不限制跨目录读写。
          </p>
          <p>
            本次有效对话仅确认一次；确认后界面将常驻醒目标识。你可随时解除绑定或停止已启动任务，历史失效绑定不会自动恢复
            YOLO。
          </p>
          <label className="flex cursor-pointer items-start gap-2 rounded-xl border border-destructive/30 bg-destructive/5 p-2.5 text-foreground">
            <Checkbox
              id="confirmYoloAck"
              checked={ackYolo}
              onCheckedChange={(v) => onAckYoloChange?.(v === true)}
              className="mt-0.5 shrink-0"
            />
            <span className="min-w-0 wrap-anywhere">
              我确认在 {targetLabel} 以系统用户{' '}
              <code className="font-mono font-semibold">{caps?.system_user || '当前用户'}</code> 开启
              YOLO
            </span>
          </label>
        </>
      ) : isServer ? (
        <>
          {isFullScope && (
            <p
              data-confirm-full-warning="true"
              className="rounded-xl border border-amber-600/35 bg-amber-50 p-2 text-amber-950"
            >
              当前访问范围为<strong>跨目录访问</strong>
              ：目标机 Hub 直接操作可免审读取工作区以外的文件，Hub
              直接写入与命令执行将先交由代审模型评估或转人工确认。
            </p>
          )}
          {isNativeDev ? (
            <p
              data-confirm-native-dev-warning="true"
              className="rounded-xl border border-amber-600/40 bg-amber-50 p-2 text-amber-950"
            >
              已开启<strong>原生 Codex 开发</strong>：Codex 可在目标机{' '}
              <code className="font-mono">workspace-write / on-request</code>{' '}
              沙箱内自主修改文件并执行命令，<strong>不经过逐次 Hub 审批</strong>
              ；超出沙箱的额外原生请求交由代审服务评估（敏感或超限转人工），整轮权限始终交本人手动确认。
            </p>
          ) : (
            <p data-confirm-native-dev-info="true">
              默认未开启原生 Codex 开发：仅允许经审批的 Hub 直接写入与只读 Codex（如一键 Review）。
            </p>
          )}
          <p>
            中转服务、终止 TLS
            的代理与上述模型提供方将看到本次提交的最小审批材料（任务目标、允许范围、操作类型及判断所需参数或变更片段）。
          </p>
          <p>
            含敏感信息、超过大小上限、模型判定需人工判断或申请整轮权限的操作，将直接经端到端加密转交本人确认。若提供方、模型或配置变更，本授权将自动失效。
          </p>
        </>
      ) : (
        <>
          {isFullScope && (
            <p data-confirm-full-warning="true">
              跨目录访问允许在目标机通过 Hub 直接读取工作区以外的文件（读取免审），Hub
              直接写入与命令执行仍需逐次经由你审批确认。
            </p>
          )}
          {isNativeDev ? (
            <p
              data-confirm-native-dev-warning="true"
              className="rounded-xl border border-amber-600/40 bg-amber-50 p-2 text-amber-950"
            >
              已开启<strong>原生 Codex 开发</strong>：Codex 可在目标机{' '}
              <code className="font-mono">workspace-write / on-request</code>{' '}
              沙箱内自主修改文件并执行命令，<strong>不经过逐次 Hub 审批</strong>
              ；超出沙箱的额外原生请求交由本人审批，整轮权限始终交本人手动确认。
            </p>
          ) : (
            <p data-confirm-native-dev-info="true">
              默认未开启原生 Codex 开发：仅允许经审批的 Hub 直接写入与只读 Codex（如一键 Review）。
            </p>
          )}
        </>
      )}
    </div>
  );
}

export function ModeConfirmDialog({
  open,
  onOpenChange,
  draft,
  prompt,
  targetDevice,
  targetCatalog,
  onConfirm,
}: ConfirmProps) {
  const [ackYolo, setAckYolo] = useState(false);

  useEffect(() => {
    if (!open) setAckYolo(false);
  }, [open]);

  const isYolo = draft.mode === 'yolo';
  const isServer = draft.mode === 'server';

  return (
    <AlertDialog open={open} onOpenChange={onOpenChange}>
      <AlertDialogContent
        id="modeConfirmDialog"
        className="flex max-h-[calc(100dvh-24px)] max-w-[calc(100vw-24px)] flex-col overflow-hidden data-[size=default]:max-w-[calc(100vw-24px)] sm:max-w-md data-[size=default]:sm:max-w-md"
      >
        <AlertDialogHeader className="flex min-h-0 min-w-0 flex-auto flex-col text-left">
          <AlertDialogTitle className="flex w-full shrink-0 items-center gap-2 wrap-anywhere">
            {isYolo ? (
              <ShieldAlert className="size-5 shrink-0 text-destructive" aria-hidden="true" />
            ) : isServer ? (
              <ShieldCheck className="size-5 shrink-0 text-primary" aria-hidden="true" />
            ) : (
              <Shield className="size-5 shrink-0 text-accent-foreground" aria-hidden="true" />
            )}
            <span>{modeConfirmTitle(draft)}</span>
          </AlertDialogTitle>
          <AlertDialogDescription asChild>
            <ModeConfirmDetails
              draft={draft}
              prompt={prompt}
              targetDevice={targetDevice}
              targetCatalog={targetCatalog}
              ackYolo={ackYolo}
              onAckYoloChange={setAckYolo}
            />
          </AlertDialogDescription>
        </AlertDialogHeader>
        <AlertDialogFooter className="shrink-0">
          <AlertDialogCancel>取消</AlertDialogCancel>
          <AlertDialogAction
            id="confirmControlModeButton"
            variant={isYolo ? 'destructive' : 'default'}
            disabled={isYolo && !ackYolo}
            onClick={(e) => {
              e.preventDefault();
              onConfirm();
            }}
          >
            {isYolo ? '确认启用 YOLO' : isServer ? '确认启用替我审批' : '确认并启动'}
          </AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  );
}

type RevokeProps = {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  binding: Binding;
  targetLabel: string;
  targetOnline: boolean;
  busy: boolean;
  onConfirm: () => void;
};

export function RevokeBindingDialog({
  open,
  onOpenChange,
  binding,
  targetLabel,
  targetOnline,
  busy,
  onConfirm,
}: RevokeProps) {
  return (
    <AlertDialog open={open} onOpenChange={onOpenChange}>
      <AlertDialogContent
        id="revokeBindingDialog"
        className="flex max-h-[calc(100dvh-24px)] max-w-[calc(100vw-24px)] flex-col overflow-hidden data-[size=default]:max-w-[calc(100vw-24px)] sm:max-w-sm data-[size=default]:sm:max-w-sm"
      >
        <AlertDialogHeader className="flex min-h-0 min-w-0 flex-auto flex-col text-left">
          <AlertDialogTitle className="w-full shrink-0 wrap-anywhere">解除跨设备绑定？</AlertDialogTitle>
          <AlertDialogDescription asChild>
            <div className="min-h-0 min-w-0 w-full flex-auto space-y-2 overflow-y-auto overscroll-contain text-left text-xs leading-5 wrap-anywhere text-muted-foreground">
              <p>
                解除 <span className="font-medium text-foreground">{targetLabel}</span>（
                <code className="font-mono wrap-anywhere">{binding.workspace}</code>
                ）的绑定后，将停止接受新操作并取消尚未处理的待审项。
              </p>
              <p>已经启动的命令或子任务不会被自动终止，仍可在联动面板中查看日志并单独停止。</p>
              {!targetOnline && (
                <p className="rounded-lg border border-amber-600/30 bg-amber-50 p-2 text-amber-900">
                  当前目标设备离线，现在点击将标记为「撤销未确认」，待设备恢复在线后自动核对，不会误显示为已停止。
                </p>
              )}
            </div>
          </AlertDialogDescription>
        </AlertDialogHeader>
        <AlertDialogFooter className="shrink-0">
          <AlertDialogCancel disabled={busy}>取消</AlertDialogCancel>
          <AlertDialogAction
            id="confirmRevokeButton"
            variant="destructive"
            disabled={busy}
            onClick={(e) => {
              e.preventDefault();
              onConfirm();
            }}
          >
            {targetOnline ? '确认解除绑定' : '标记撤销（待确认）'}
          </AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  );
}
