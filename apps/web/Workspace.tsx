import { useCallback, useEffect, useEffectEvent, useLayoutEffect, useRef, useState } from 'react';
import { useLocation } from 'react-router';
import { usePageNavigation, workspacePath } from './routes';
import { type Receipt, type Remote } from '../../packages/protocol/remote.js';
import { JobDisplay } from './JobDisplay';
import { AgentForm } from './AgentForm';
import { selectionFor } from './agentSelection';
import { ControlPanel, type ControlPanelCounts, type ControlPanelTab } from './ControlPanel';
import {
  canWebApproveJob,
  defaultControlDraft,
  verifyBindingWithCatalog,
  type ApprovalSummary,
  type BindingVerification,
  type ControlDraft,
} from './control';
import {
  isRevocationConfirmed,
  isRevocationPending,
  revokeBinding,
  useRevocationStatus,
} from './revocations';
import { ConversationRail } from './ConversationRail';
import { freshDraftKey, useDrafts, type WorkspaceMemory } from './drafts';
import { Files } from './Files';
import { FleetRail } from './FleetRail';
import { useFleet } from './fleet';
import { NativeConversationView } from './NativeConversationView';
import {
  labels,
  live,
  settingsText,
  message,
  type Catalog,
  type Conversation,
  type Device,
  type Job,
  type Tab,
  type WorkspaceInfo,
} from './types';
import { isModelId, type FleetStatus } from '../../packages/protocol/jobs.js';
import { watch } from './watch';
import { ShellView, shellState, shellTime } from './ShellView';
import { DeviceName } from './DeviceName';
import { ModelLabel } from './ModelLabel';
import { WorkspacePicker } from './WorkspacePicker';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import {
  InputGroup,
  InputGroupAddon,
  InputGroupButton,
  InputGroupInput,
} from '@/components/ui/input-group';
import { ScrollArea } from '@/components/ui/scroll-area';
import { Separator } from '@/components/ui/separator';
import { Sheet, SheetContent, SheetDescription, SheetTitle, SheetTrigger } from '@/components/ui/sheet';
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs';
import { cn } from '@/lib/utils';
import {
  Bot,
  FileBox,
  LayoutGrid,
  LogOut,
  PanelLeft,
  PanelRight,
  Plus,
  UserRound,
  RefreshCw,
  Search,
  SquareTerminal,
} from 'lucide-react';

const tabs = [
  ['agent', '子代理', Bot],
  ['terminal', '终端', SquareTerminal],
  ['files', '文件', FileBox],
] as const;
const wideScreen = window.matchMedia('(min-width: 900px)');
const panelScreen = window.matchMedia('(min-width: 1120px)');

type JobListCursor = { id: string; started: number };
type JobListPage = { items: Job[]; more: boolean; cursor?: JobListCursor };
const MAX_COUNT_JOB_PAGES = 10;

export function fleetHasApproval(
  devices: Device[],
  getStatus: (name: string) => FleetStatus | undefined,
  accountName: string,
) {
  return devices.some((device) => {
    if (!device.online) return false;
    const status = getStatus(device.name);
    if (!status) return false;
    return (
      status.jobs.some((item) => canWebApproveJob(item, accountName)) ||
      (status.file_approvals?.length ?? 0) > 0
    );
  });
}

export function mergeJobRead(
  active: Job | undefined,
  latest: Job,
  hydrated: WeakSet<Job>,
): Job | undefined {
  hydrated.add(latest);
  if (!active || active.id !== latest.id) return active;
  if (active.version === latest.version && hydrated.has(active)) return active;
  return latest;
}

function normalizeJobListPage(raw: JobListPage | Job[] | null | undefined): JobListPage {
  if (Array.isArray(raw)) return { items: raw, more: false };
  if (raw && Array.isArray(raw.items)) {
    const cursor =
      raw.cursor && typeof raw.cursor.id === 'string' && Number.isFinite(raw.cursor.started)
        ? { id: raw.cursor.id, started: raw.cursor.started }
        : undefined;
    return { items: raw.items, more: Boolean(raw.more && cursor), cursor };
  }
  return { items: [], more: false };
}

type Props = {
  memory: WorkspaceMemory;
  tab: Tab;
  itemId?: string;
  target: string;
  devices: Device[];
  connected: boolean;
  online: boolean;
  remote: Remote;
  toast: (text: string) => void;
  choose: (device: string) => void;
  refreshDevices: () => void;
  logout: () => void;
};

export function Workspace({
  memory,
  tab,
  itemId,
  target,
  online,
  connected,
  remote,
  devices,
  choose,
  toast,
  refreshDevices,
  logout,
}: Props) {
  const navigate = usePageNavigation();
  const { pathname } = useLocation();
  const [drawer, setDrawer] = useState(false);
  const [wide, setWide] = useState(wideScreen.matches);
  const [panelWide, setPanelWide] = useState(panelScreen.matches);
  const [controlDrawer, setControlDrawer] = useState(false);
  const [panelCollapsed, setPanelCollapsed] = useState(false);
  const [panelTab, setPanelTab] = useState<ControlPanelTab>('jobs');
  const [panelCounts, setPanelCounts] = useState<ControlPanelCounts>({
    pendingApprovals: 0,
    reviewingApprovals: 0,
    runningChildren: 0,
  });
  useEffect(() => {
    const resize = () => {
      setWide(wideScreen.matches);
      setDrawer(false);
    };
    const resizePanel = () => {
      setPanelWide(panelScreen.matches);
      if (panelScreen.matches) setControlDrawer(false);
    };
    wideScreen.addEventListener('change', resize);
    panelScreen.addEventListener('change', resizePanel);
    return () => {
      wideScreen.removeEventListener('change', resize);
      panelScreen.removeEventListener('change', resizePanel);
    };
  }, []);

  const fleet = useFleet();
  const catalog = fleet.catalog(target);
  const available = online && !!catalog;
  const hasWorkspaceHistory = catalog?.workspace_history === true;
  const defaultProject = catalog?.project;
  const {
    workspace,
    shell,
    setShell,
    job,
    setJob,
    nativeConv,
    historySource,
    setHistorySource,
    railView,
    setRailView,
    prompt,
    setPrompt,
    attachments,
    setAttachments,
    mentionMode,
    setMentionMode,
    directPick,
    setDirectPick,
    controlDraft,
    setControlDraft,
    selection,
    setSelection,
    clearDraft,
    openJob,
    openNative,
    seedNativeSelection,
    switchWorkspace,
    syncWorkspace,
  } = useDrafts(memory, target, tab, catalog);
  const activeWorkspace = hasWorkspaceHistory ? workspace || defaultProject || '' : defaultProject || '';
  const workspaceScope = freshDraftKey(activeWorkspace, defaultProject);
  const nativeScope = nativeConv ? `${nativeConv.source}:${nativeConv.id}` : '';
  const hasActiveThread = Boolean(job || (hasWorkspaceHistory && nativeConv));
  const nonDefaultWorkspace =
    hasWorkspaceHistory && !!defaultProject && !!activeWorkspace && activeWorkspace !== defaultProject;
  const session = { remote, target, available, toast };
  const hasApproval = fleetHasApproval(fleet.devices, fleet.status, remote.cfg.name);
  const selected = devices.find((device) => device.name === target);
  const displayName = selected?.alias || target;
  const [rows, setRows] = useState<Job[]>([]);
  const [refresh, setRefresh] = useState(0);
  const [windows, setWindows] = useState<Job[]>([]);
  const terminal = tab === 'terminal';
  const historyName = terminal ? '终端窗口' : '任务历史';
  const [lookup, setLookup] = useState('');
  const activePage = useRef<() => boolean>(() => false);
  const hydratedJobs = useRef(new WeakSet<Job>());
  const updateJob = useCallback(
    (latest: Job) => {
      setJob((active) => mergeJobRead(active, latest, hydratedJobs.current));
    },
    [setJob],
  );
  const updateShell = useCallback(
    (latest: Job) => {
      setShell((active) =>
        active?.id === latest.id && active.version !== latest.version ? latest : active,
      );
    },
    [setShell],
  );
  // A live read can be newer than the last history refresh.
  const currentJob = terminal ? shell : job;
  const history = (terminal ? windows : rows).map((row) =>
    currentJob?.id === row.id ? currentJob : row,
  );

  // Linked remote binding verification & revoke management
  const remoteSnapshot = job?.remote_target;
  const remoteTargetDevice = remoteSnapshot
    ? devices.find((d) => d.name === remoteSnapshot.target)
    : undefined;
  const remoteTargetOnline = connected && Boolean(remoteTargetDevice?.online);
  const [bindingState, setBindingState] = useState<{
    bindingId: string;
    target: string;
    verification: BindingVerification;
  }>({
    bindingId: '',
    target: '',
    verification: { status: 'verifying' },
  });
  const [verifyTick, setVerifyTick] = useState(0);

  const bindingId = remoteSnapshot?.binding_id ?? '';
  const bindingTarget = remoteSnapshot?.target ?? '';
  const revocation = useRevocationStatus(bindingTarget, bindingId);
  const revokingBinding = Boolean(bindingId && revocation.inFlight);

  // Never expose a previous job's verification state while the active job/binding is switching,
  // and never allow an in-flight catalog check to override a pending or confirmed revocation.
  const bindingVerification: BindingVerification = !remoteSnapshot
    ? { status: 'verifying' }
    : revocation.pending
      ? {
          status: 'revoke_unconfirmed',
          binding: remoteSnapshot,
          reason: revocation.inFlight
            ? '正在重新发送解除绑定请求…'
            : !remoteTargetOnline
              ? '目标设备离线，绑定撤销尚未确认，恢复连接后将自动重发解除请求'
              : revocation.error || '绑定撤销尚未确认，请点击「重试解除」以确认撤销',
        }
      : revocation.confirmed
        ? {
            status: 'revoked',
            binding: remoteSnapshot,
            reason: '已解除绑定，不再接受新操作；已启动的子任务仍可在联动面板中查看与停止',
          }
        : !remoteTargetOnline
          ? {
              status: 'offline',
              binding: remoteSnapshot,
              reason: '目标设备离线，已暂停新操作，恢复在线后将自动核验绑定状态',
            }
          : bindingState.bindingId === remoteSnapshot.binding_id &&
              bindingState.target === remoteSnapshot.target &&
              (!bindingState.verification.binding ||
                (bindingState.verification.binding.binding_id === remoteSnapshot.binding_id &&
                  bindingState.verification.binding.target === remoteSnapshot.target))
            ? bindingState.verification
            : { status: 'verifying', binding: remoteSnapshot };

  useEffect(() => {
    if (!remoteSnapshot) {
      setBindingState({ bindingId: '', target: '', verification: { status: 'verifying' } });
      setPanelCounts({ pendingApprovals: 0, reviewingApprovals: 0, runningChildren: 0 });
      setControlDrawer(false);
      return;
    }
    if (revocation.pending || revocation.confirmed) {
      setBindingState({
        bindingId: remoteSnapshot.binding_id,
        target: remoteSnapshot.target,
        verification: { status: 'verifying', binding: remoteSnapshot },
      });
      return;
    }
    if (!remoteTargetOnline) {
      setBindingState({
        bindingId: remoteSnapshot.binding_id,
        target: remoteSnapshot.target,
        verification: {
          status: 'offline',
          binding: remoteSnapshot,
          reason: '目标设备离线，已暂停新操作，恢复在线后将自动核验绑定状态',
        },
      });
      return;
    }
    const snapshot = remoteSnapshot;
    const setScoped = (verification: BindingVerification) =>
      setBindingState({
        bindingId: snapshot.binding_id,
        target: snapshot.target,
        verification,
      });
    let cancelled = false;

    setBindingState((prev) =>
      prev.bindingId === snapshot.binding_id &&
      prev.target === snapshot.target &&
      prev.verification.status === 'valid' &&
      prev.verification.binding?.binding_id === snapshot.binding_id &&
      prev.verification.binding?.target === snapshot.target
        ? prev
        : {
            bindingId: snapshot.binding_id,
            target: snapshot.target,
            verification: { status: 'verifying', binding: snapshot },
          },
    );
    void verifyBindingWithCatalog(remote, snapshot).then((result) => {
      if (
        cancelled ||
        isRevocationPending(snapshot.target, snapshot.binding_id) ||
        isRevocationConfirmed(snapshot.target, snapshot.binding_id)
      ) {
        return;
      }
      const matched =
        result.binding &&
        result.binding.binding_id === snapshot.binding_id &&
        result.binding.target === snapshot.target
          ? result.binding
          : undefined;
      if (result.status === 'valid' && !matched) {
        setScoped({
          status: 'invalid',
          reason: '目标设备返回的绑定标识不匹配，已暂停操作',
        });
        return;
      }
      setScoped(matched ? { ...result, binding: matched } : { ...result, binding: undefined });
    });
    return () => {
      cancelled = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [
    bindingId,
    bindingTarget,
    remoteTargetOnline,
    revocation.pending,
    revocation.confirmed,
    remote,
    verifyTick,
  ]);

  const showDesktopControlPanel = Boolean(
    remoteSnapshot && tab === 'agent' && panelWide && !panelCollapsed,
  );
  const controlPanelMounted =
    Boolean(remoteSnapshot && tab === 'agent') &&
    (showDesktopControlPanel || (!panelWide && controlDrawer));

  // Keep approval and running child counts fresh even when the control panel is collapsed or closed.
  useEffect(() => {
    if (!bindingId || !bindingTarget || !remoteTargetOnline || controlPanelMounted) return;
    return watch(
      async (signal) => {
        const fetchRunningChildren = async () => {
          const seen = new Set<string>();
          let runningCount = 0;
          let cursor: JobListCursor | undefined;
          for (let pageIndex = 0; pageIndex < MAX_COUNT_JOB_PAGES; pageIndex++) {
            const raw = await remote.peer<JobListPage | Job[]>(bindingTarget, 'job.list', {
              binding_id: bindingId,
              page: true,
              ...(cursor ? { cursor } : {}),
            });
            if (signal.aborted) return runningCount;
            const page = normalizeJobListPage(raw);
            for (const child of page.items) {
              if (seen.has(child.id)) continue;
              seen.add(child.id);
              if (live(child)) runningCount++;
            }
            if (!page.more || !page.cursor) break;
            if (cursor && page.cursor.id === cursor.id && page.cursor.started === cursor.started) break;
            cursor = page.cursor;
          }
          return runningCount;
        };
        const [approvals, runningChildren] = await Promise.all([
          remote
            .peer<ApprovalSummary[]>(bindingTarget, 'approval.list', {
              binding_id: bindingId,
            })
            .catch(() => []),
          fetchRunningChildren().catch(() => 0),
        ]);
        if (signal.aborted) return;
        setPanelCounts({
          pendingApprovals: approvals.filter((a) => a.state === 'pending').length,
          reviewingApprovals: approvals.filter((a) => a.state === 'reviewing').length,
          runningChildren,
        });
        return 3000;
      },
      () => {},
    );
  }, [bindingId, bindingTarget, remoteTargetOnline, controlPanelMounted, remote]);

  const handleOpenControlPanel = useCallback(
    (nextTab?: ControlPanelTab) => {
      if (nextTab) setPanelTab(nextTab);
      if (panelWide) setPanelCollapsed(false);
      else setControlDrawer(true);
    },
    [panelWide],
  );

  const handleRevokeBinding = useCallback(async () => {
    if (!remoteSnapshot || revokingBinding) return;
    const snapshot = remoteSnapshot;
    const outcome = await revokeBinding(
      remote,
      snapshot.target,
      snapshot.binding_id,
      remoteTargetOnline,
    );
    if (!outcome.persisted && outcome.status !== 'revoked') {
      toast('浏览器未允许本地存储，撤销队列仅在当前页面有效');
    }
    if (outcome.status === 'revoked') {
      toast('已解除跨设备绑定');
    } else {
      toast(outcome.error || '绑定撤销尚未确认');
    }
  }, [remoteSnapshot, revokingBinding, remote, remoteTargetOnline, toast]);

  function handleReauthorizeBinding(seed: Pick<ControlDraft, 'target' | 'workspace'>) {
    const claudeSource =
      selection?.agent === 'claude' ? selection : job?.agent === 'claude' ? job : undefined;
    const nextSelection =
      catalog && Object.hasOwn(catalog.agents, 'claude')
        ? selectionFor(
            catalog,
            'claude',
            claudeSource
              ? {
                  model: isModelId(claudeSource.model) ? claudeSource.model : undefined,
                  effort: claudeSource.effort,
                  speed: claudeSource.speed,
                }
              : undefined,
          )
        : undefined;
    select();
    if (nextSelection) setSelection(nextSelection);
    setControlDraft({
      ...defaultControlDraft(),
      target: seed.target,
      workspace: seed.workspace,
    });
  }

  // Reset lookup and mobile drawer on path changes (including Back/Forward).
  useLayoutEffect(() => {
    setLookup('');
    setDrawer(false);
  }, [pathname]);

  // Invalidate pending lookups, uploads, sends, and shell opens across path,
  // device, workspace, or native conversation switches without reacting to
  // initial catalog resolution for the default workspace.
  useLayoutEffect(() => {
    let active = true;
    activePage.current = () => active;
    return () => {
      active = false;
    };
  }, [pathname, target, workspaceScope, nativeScope]);

  const lastWorkspaceScope = useRef(workspaceScope);
  useLayoutEffect(() => {
    if (lastWorkspaceScope.current === workspaceScope) return;
    lastWorkspaceScope.current = workspaceScope;
    setRows([]);
    setWindows([]);
  }, [workspaceScope]);

  function guard() {
    return activePage.current;
  }

  const resolving = tab !== 'files' && itemId !== currentJob?.id;
  const restoreItem = useEffectEvent((item?: Job) => {
    if (terminal) {
      setShell(item);
      if (hasWorkspaceHistory && item) syncWorkspace(item.workspace ?? defaultProject);
    } else {
      openJob(item);
    }
  });
  // Normally a click already supplied the row. On reload, Back/Forward, or a
  // jump from another device, resolve the URL against the owning workstation.
  useLayoutEffect(() => {
    if (!resolving) return;
    if (!itemId) {
      restoreItem();
      return;
    }
    if (!online) return;
    return watch(async (signal) => {
      const item = await remote.peer<Job | null>(target, 'workspace.item', { id: itemId, tab });
      if (signal.aborted) return;
      if (item) restoreItem(item);
      else {
        toast(tab === 'terminal' ? '当前设备未找到这个窗口' : '当前设备未找到这个任务');
        navigate(workspacePath(target, tab), { replace: true });
      }
    }, toast);
  }, [resolving, itemId, online, remote, target, tab, navigate, toast]);

  useEffect(() => {
    if (!available) return;
    const params = hasWorkspaceHistory && activeWorkspace ? { workspace: activeWorkspace } : undefined;
    return watch(async (signal) => {
      const items = await remote.peer<Job[]>(target, terminal ? 'shell.list' : 'job.list', params);
      if (signal.aborted) return;
      if (terminal) setWindows(items);
      else setRows(items);
      return 2400;
    }, toast);
  }, [available, remote, target, terminal, hasWorkspaceHistory, activeWorkspace, refresh, toast]);

  function visit(next: Tab, id?: string) {
    const path = workspacePath(target, next, id);
    navigate(path);
  }
  function select(next?: Job) {
    setDrawer(false);
    if (next?.interactive) {
      setShell(next);
      if (hasWorkspaceHistory) syncWorkspace(next.workspace ?? defaultProject);
      setWindows((items) => (items.some((item) => item.id === next.id) ? items : [next, ...items]));
      visit('terminal', next.id);
    } else {
      openJob(next);
      visit('agent', next?.id);
    }
    setRefresh((n) => n + 1);
  }
  function selectNative(conv: Conversation) {
    setDrawer(false);
    openNative(conv);
    visit('agent');
  }
  function handleNativeContinued(started: Job) {
    setHistorySource('hub');
    select(started);
  }
  function handleSelectWorkspace(info: WorkspaceInfo) {
    if (!info.path || info.path === activeWorkspace) return;
    const jobDiffers = !!job && (job.workspace ?? defaultProject) !== info.path;
    const shellDiffers = !!shell && (shell.workspace ?? defaultProject) !== info.path;
    const clearAgent = jobDiffers || (tab === 'agent' && !!itemId && !job);
    const clearTerminal = shellDiffers || (tab === 'terminal' && !!itemId && !shell);
    setRows([]);
    setWindows([]);
    switchWorkspace(info.path, { clearJob: clearAgent, clearShell: clearTerminal });
    setLookup('');
    if (tab === 'agent' && clearAgent) visit('agent');
    else if (tab === 'terminal' && clearTerminal) visit('terminal');
    setRefresh((n) => n + 1);
  }
  function switchTab(next: Tab) {
    visit(next, next === 'terminal' ? shell?.id : job?.id);
  }
  function attach(receipt: Receipt) {
    const freshKey = freshDraftKey(activeWorkspace, defaultProject);
    const freshDraft = memory.get(target)?.drafts.get(freshKey);
    if (
      job?.remote_target ||
      job?.binding_id ||
      (!job && !nativeConv && controlDraft.target) ||
      (job?.kind === 'terminal' && freshDraft?.controlDraft?.target)
    ) {
      return toast('跨设备严格远程模式下不支持添加本机附件');
    }
    const files = job?.kind === 'terminal' ? (freshDraft?.attachments ?? []) : attachments;
    if (files.length >= 8) return toast('每次最多 8 个附件');
    if (job?.kind === 'terminal') select();
    else switchTab('agent');
    setAttachments([...files, receipt]);
  }
  async function find() {
    const id = lookup.trim();
    if (terminal && id.length < 32) {
      const matches = windows.filter((item) => item.id.startsWith(id));
      if (matches.length !== 1)
        return toast(matches.length ? '请多输入几位窗口 ID' : '未找到窗口，请输入完整 ID');
      setLookup('');
      return select(matches[0]);
    }
    if (!/^[a-f0-9]{32}$/.test(id)) return toast(terminal ? '窗口 ID 无效' : '需要 32 位完整任务 ID');
    const current = guard();
    try {
      const item = await remote.peer<Job | null>(target, 'workspace.item', { id, tab });
      if (!current()) return;
      if (!item) return toast(terminal ? '当前设备未找到这个窗口' : '当前设备未找到这个任务');
      setLookup('');
      select(item);
    } catch (error) {
      if (current()) toast(message(error));
    }
  }
  async function refreshAll() {
    refreshDevices();
    setRefresh((n) => n + 1);
    if (!available) return;
    const capsPromise = remote
      .peer<Catalog>(target, 'catalog', { refresh: true })
      .then((caps) => fleet.updateCatalog(target, caps));
    await Promise.all([capsPromise, fleet.refreshUsage(target).catch(() => {})]);
  }
  const rail = (
    <aside
      id="rail"
      aria-label={historyName}
      className="flex h-full min-h-0 flex-col bg-sidebar text-sidebar-foreground"
    >
      <div
        className={cn('flex h-12 shrink-0 items-center justify-between gap-2 px-3.5', !wide && 'pr-12')}
      >
        <button
          type="button"
          onClick={() => {
            setDrawer(false);
            fleet.showOverview();
          }}
          className="flex min-w-0 items-center gap-2 rounded-lg py-1 text-left text-[15px] font-semibold tracking-tight transition-opacity outline-none hover:opacity-80 focus-visible:ring-2 focus-visible:ring-ring"
          title="返回跨设备总览"
        >
          <img className="size-6" src="/icon.svg" alt="" />
          <span className="truncate">Agent Hub</span>
        </button>
        {!terminal && hasActiveThread && (
          <Button
            type="button"
            variant="ghost"
            size="icon-sm"
            className="size-7 rounded-lg text-muted-foreground hover:bg-background/80 hover:text-foreground"
            aria-label="新建任务"
            title="新建任务"
            onClick={() => select()}
          >
            <Plus className="size-4" aria-hidden="true" />
          </Button>
        )}
      </div>
      <FleetRail onNavigate={() => setDrawer(false)} />
      <Separator className="bg-border/70" />
      {hasWorkspaceHistory && !terminal ? (
        <ConversationRail
          key={activeWorkspace}
          session={session}
          catalog={catalog}
          workspace={activeWorkspace}
          railView={railView}
          setRailView={setRailView}
          source={historySource}
          setSource={setHistorySource}
          rows={rows}
          currentJob={job}
          activeNative={nativeConv}
          lookup={lookup}
          setLookup={setLookup}
          onLookupSubmit={() => void find()}
          refreshSignal={refresh}
          onRefreshAll={() => refreshAll().catch((e) => toast(message(e)))}
          onSelectJob={(item) => select(item)}
          onSelectNative={selectNative}
          guard={guard}
        />
      ) : (
        <>
          <div className="flex items-center justify-between px-3.5 pt-2.5 pb-1">
            <h2 className="text-xs font-medium text-muted-foreground">{historyName}</h2>
            <Button
              id="refresh"
              size="xs"
              variant="ghost"
              className="h-6 gap-1 px-1.5 text-[11px] text-muted-foreground hover:text-foreground"
              aria-label="刷新设备和历史"
              onClick={() => refreshAll().catch((e) => toast(message(e)))}
            >
              <RefreshCw className="size-3" />
              刷新
            </Button>
          </div>
          <form
            id="lookup"
            className="px-3 pb-2"
            onSubmit={(e) => {
              e.preventDefault();
              void find();
            }}
          >
            <InputGroup className="h-8 rounded-lg border-border/70 bg-background/80">
              <InputGroupInput
                id="jobID"
                aria-label={terminal ? '窗口 ID' : '任务 ID'}
                placeholder={terminal ? '输入窗口 ID 或前几位' : '粘贴完整任务 ID'}
                maxLength={32}
                required
                className="text-xs"
                value={lookup}
                onChange={(e) => setLookup(e.target.value)}
              />
              <InputGroupAddon align="inline-end">
                <InputGroupButton
                  type="submit"
                  aria-label={terminal ? '查找窗口' : '查找任务'}
                  size="icon-xs"
                  disabled={!available}
                >
                  <Search />
                </InputGroupButton>
              </InputGroupAddon>
            </InputGroup>
          </form>
          <ScrollArea
            id="history"
            className="min-h-0 flex-1 [&_[data-slot=scroll-area-viewport]>div]:!block"
          >
            <div className="flex flex-col gap-0.5 px-2.5 py-1">
              {!history.length && (
                <p className="py-8 text-center text-xs text-muted-foreground">
                  {terminal ? '还没有终端窗口' : '还没有任务'}
                </p>
              )}
              {history.map((row) => {
                const isCommand = row.kind === 'terminal' && !row.interactive;
                return (
                  <Button
                    type="button"
                    variant="ghost"
                    key={row.id}
                    data-id={row.id}
                    aria-current={currentJob?.id === row.id ? 'true' : undefined}
                    className="h-auto w-full flex-col items-start gap-1 rounded-lg px-2.5 py-2 text-left hover:bg-background/60 aria-current:bg-background aria-current:shadow-2xs aria-current:ring-1 aria-current:ring-border/60"
                    onClick={() => select(row)}
                  >
                    <span className="flex w-full items-center gap-1.5 text-[13px] font-medium">
                      {(row.interactive || isCommand) && (
                        <SquareTerminal className="size-3.5 shrink-0 text-muted-foreground" />
                      )}
                      <span className={cn('truncate', isCommand && 'font-mono text-xs')}>
                        {row.title}
                      </span>
                      {row.interactive && (
                        <code className="ml-auto text-[10px] font-normal text-muted-foreground">
                          {row.id.slice(0, 7)}
                        </code>
                      )}
                    </span>
                    <span className="flex w-full items-center gap-1.5 text-[11px] text-muted-foreground">
                      <span
                        aria-hidden="true"
                        className={cn(
                          'size-1.5 shrink-0 rounded-full bg-muted-foreground/50',
                          row.state === 'running' && 'bg-primary',
                          row.approval_id && 'bg-amber-600',
                          (row.state === 'queued' || row.state === 'stopping') && 'bg-amber-600',
                          (row.state === 'failed' || row.state === 'interrupted') && 'bg-destructive',
                        )}
                      />
                      <span className="truncate">
                        {row.interactive
                          ? shellState(row)
                          : (isCommand ? '命令' : (row.agent ?? '子代理')) +
                            ' · ' +
                            (row.approval_id ? '等待审批' : labels[row.state])}
                      </span>
                      {row.interactive ? (
                        <span className="ml-auto tabular-nums">{shellTime(row)}</span>
                      ) : (
                        <code className="ml-auto text-[10px]">{row.id.slice(0, 7)}</code>
                      )}
                    </span>
                    {row.kind === 'agent' && (
                      <ModelLabel
                        className="w-full text-left text-[11px] text-muted-foreground"
                        title={settingsText(row)}
                      >
                        {settingsText(row, true)}
                      </ModelLabel>
                    )}
                  </Button>
                );
              })}
            </div>
          </ScrollArea>
        </>
      )}
      <Separator className="bg-border/70" />
      <div className="flex items-center justify-between gap-2 px-3 py-2 pb-[max(.5rem,env(safe-area-inset-bottom))]">
        <span
          id="identity"
          className="flex min-w-0 items-center gap-2 pl-1 text-xs text-muted-foreground"
        >
          <UserRound className="size-3.5 shrink-0" />
          <span className="truncate font-medium text-foreground/85" title={remote.cfg.name}>
            账号 · {remote.cfg.name}
          </span>
        </span>
        <Button
          id="logout"
          variant="ghost"
          size="xs"
          className="h-7 gap-1 px-2 text-xs text-muted-foreground hover:text-foreground"
          onClick={logout}
        >
          <LogOut className="size-3.5" />
          退出登录
        </Button>
      </div>
    </aside>
  );

  const connectionBadge = (
    <Badge
      id="connection"
      variant="secondary"
      role="status"
      className={cn(
        'h-6 shrink-0 gap-1.5 rounded-full bg-muted/70 px-2 text-[11px] font-medium',
        !online && 'text-muted-foreground',
      )}
    >
      <span
        aria-hidden="true"
        className={cn('size-1.5 rounded-full bg-muted-foreground/45', online && 'bg-emerald-600')}
      />
      {!connected ? '已断开' : online ? '在线' : '离线'}
    </Badge>
  );

  const workspacePicker = (
    <WorkspacePicker
      session={session}
      enabled={hasWorkspaceHistory}
      defaultProject={defaultProject}
      activeWorkspace={activeWorkspace}
      onSelectWorkspace={handleSelectWorkspace}
    />
  );

  return (
    <main id="work" className="flex h-dvh overflow-hidden bg-background">
      {wide && <div className="w-64 shrink-0 border-r border-border/75 xl:w-[17rem]">{rail}</div>}
      <Tabs
        value={tab}
        onValueChange={(next) => switchTab(next as Tab)}
        className="min-w-0 flex-1 gap-0"
      >
        {wide ? (
          /* Wide desktop layout: Codex / Claude Code App single unified top bar */
          <header className="flex h-12 shrink-0 items-center justify-between gap-3 border-b border-border/75 bg-background/95 px-4 backdrop-blur-sm xl:px-5">
            <div className="flex min-w-0 flex-1 items-center gap-1.5">
              <Button
                id="showOverview"
                type="button"
                variant="ghost"
                size="sm"
                aria-label="返回总览"
                title="返回总览"
                className="h-8 shrink-0 gap-1.5 rounded-lg px-2 text-xs font-medium text-muted-foreground hover:bg-muted/70 hover:text-foreground"
                onClick={() => fleet.showOverview()}
              >
                <LayoutGrid className="size-3.5" aria-hidden="true" />
                <span>总览</span>
              </Button>
              <span aria-hidden="true" className="select-none text-xs text-border">
                /
              </span>
              <DeviceName
                devices={devices}
                selected={selected}
                connected={connected}
                choose={choose}
                rename={async (alias) => {
                  await remote.request('device.rename', { to: target, alias });
                  refreshDevices();
                }}
              />
              {connectionBadge}
              {workspacePicker}
            </div>

            <div className="flex shrink-0 items-center gap-2">
              <TabsList
                variant="default"
                aria-label="工作区"
                className="h-8 rounded-lg bg-muted/70 p-0.5"
              >
                {tabs.map(([key, name, Icon]) => (
                  <TabsTrigger
                    key={key}
                    value={key}
                    data-tab={key}
                    className="h-7 gap-1.5 rounded-md px-2.5 text-xs font-medium text-muted-foreground data-active:bg-background data-active:text-foreground data-active:shadow-2xs"
                  >
                    <Icon className="size-3.5" />
                    {name}
                  </TabsTrigger>
                ))}
              </TabsList>
              {remoteSnapshot && tab === 'agent' && panelWide && panelCollapsed && (
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  className={cn(
                    'h-8 gap-1.5 rounded-lg px-2.5 text-xs',
                    panelCounts.pendingApprovals > 0 &&
                      'border-amber-600/40 bg-amber-500/12 text-amber-900 hover:bg-amber-500/20',
                  )}
                  onClick={() => setPanelCollapsed(false)}
                >
                  <PanelRight className="size-3.5" aria-hidden="true" />
                  <span>联动</span>
                  {panelCounts.pendingApprovals > 0 && (
                    <span className="rounded-full bg-amber-600 px-1.5 py-0.25 text-[10px] font-semibold text-white tabular-nums">
                      {panelCounts.pendingApprovals}
                    </span>
                  )}
                </Button>
              )}
            </div>
          </header>
        ) : (
          /* Narrow / Mobile layout: ChatGPT Mobile Remote Control slim header + pill switcher */
          <header className="shrink-0 border-b border-border/70 bg-background/95 backdrop-blur-md">
            <div className="flex h-12 items-center gap-1.5 px-2.5 sm:px-4">
              <Sheet open={drawer} onOpenChange={setDrawer}>
                <SheetTrigger asChild>
                  <Button
                    id="historyButton"
                    variant="ghost"
                    size="icon"
                    aria-label={hasApproval ? `${historyName}（有待审批任务）` : historyName}
                    className="relative size-9 shrink-0 rounded-full text-foreground/80 hover:bg-muted/70"
                  >
                    <PanelLeft className="size-4.5" aria-hidden="true" />
                    <span className="sr-only">历史</span>
                    {hasApproval && (
                      <span
                        aria-hidden="true"
                        className="absolute top-1.5 right-1.5 size-2 rounded-full bg-amber-600 ring-2 ring-background"
                      />
                    )}
                  </Button>
                </SheetTrigger>
                <SheetContent side="left" className="gap-0 p-0 data-[side=left]:w-[min(88vw,20rem)]">
                  <SheetTitle className="sr-only">{historyName}</SheetTitle>
                  <SheetDescription className="sr-only">
                    {terminal ? '查看历史窗口或连接运行中的终端' : '查找或选择要继续查看的任务'}
                  </SheetDescription>
                  {rail}
                </SheetContent>
              </Sheet>

              <div className="flex min-w-0 flex-1 items-center justify-center gap-1.5">
                <DeviceName
                  devices={devices}
                  selected={selected}
                  connected={connected}
                  choose={choose}
                  rename={async (alias) => {
                    await remote.request('device.rename', { to: target, alias });
                    refreshDevices();
                  }}
                />
                {connectionBadge}
              </div>

              <Button
                id="showOverview"
                type="button"
                variant="ghost"
                size="icon"
                aria-label="返回总览"
                title="返回总览"
                className="size-9 shrink-0 rounded-full text-foreground/80 hover:bg-muted/70"
                onClick={() => fleet.showOverview()}
              >
                <LayoutGrid className="size-4.5" aria-hidden="true" />
                <span className="sr-only">总览</span>
              </Button>
            </div>

            <div className="flex h-10 items-center justify-between gap-2 px-2.5 pb-1.5 sm:px-4">
              <TabsList
                variant="default"
                aria-label="工作区"
                className={cn(
                  'h-8 shrink-0 rounded-full bg-muted/75 p-0.5',
                  !(hasWorkspaceHistory && available && defaultProject) &&
                    'mx-auto w-full max-w-xs sm:mx-0 sm:w-fit',
                )}
              >
                {tabs.map(([key, name, Icon]) => (
                  <TabsTrigger
                    key={key}
                    value={key}
                    data-tab={key}
                    className="h-7 gap-1 rounded-full px-2.5 text-xs font-medium text-muted-foreground data-active:bg-background data-active:text-foreground data-active:shadow-2xs min-[400px]:px-3"
                  >
                    <Icon className="hidden size-3.5 min-[400px]:block" />
                    {name}
                  </TabsTrigger>
                ))}
              </TabsList>
              {available && defaultProject && (
                <div
                  className={cn(
                    'min-w-0 flex-1 justify-end',
                    hasWorkspaceHistory ? 'flex' : 'hidden sm:flex',
                  )}
                >
                  {workspacePicker}
                </div>
              )}
            </div>
          </header>
        )}

        <div className="body min-h-0 flex-1 overflow-auto overscroll-contain">
          {resolving ? (
            <div role="status" className="grid h-full place-items-center text-sm text-muted-foreground">
              {online ? (terminal ? '正在读取终端窗口…' : '正在读取任务…') : '设备离线，等待重新连接…'}
            </div>
          ) : (
            <>
              {/* Keep the same log node and byte offset while browsing files. */}
              <TabsContent
                value="agent"
                forceMount
                hidden={tab !== 'agent'}
                className={cn('flex min-h-full', showDesktopControlPanel && 'h-full overflow-hidden')}
              >
                <div
                  className={cn(
                    'flex min-w-0 flex-1',
                    showDesktopControlPanel && 'min-h-0 overflow-y-auto overscroll-contain',
                  )}
                >
                  <section
                    id="jobsView"
                    className={cn(
                      'mx-auto flex min-w-0 w-full flex-col',
                      wide ? 'max-w-3xl xl:max-w-[52rem]' : 'max-w-2xl',
                      hasActiveThread
                        ? wide
                          ? 'gap-2 px-6 pt-3.5 pb-4'
                          : 'gap-1.5 px-2.5 pt-2 pb-[max(0.5rem,env(safe-area-inset-bottom))] sm:px-5'
                        : wide
                          ? 'justify-center gap-5 px-8 py-10'
                          : 'gap-2 px-2.5 pt-3 pb-[max(0.75rem,env(safe-area-inset-bottom))] sm:px-5',
                    )}
                  >
                    {!job && hasWorkspaceHistory && nativeConv ? (
                      <NativeConversationView
                        key={`${nativeConv.workspace}:${nativeConv.source}:${nativeConv.id}`}
                        session={session}
                        conversation={nativeConv}
                        defaultProject={defaultProject}
                        fresh={() => select()}
                        onPageMeta={seedNativeSelection}
                      />
                    ) : (
                      <JobDisplay
                        key={job?.id ?? ''}
                        session={session}
                        job={job}
                        displayName={displayName}
                        tab={tab}
                        wide={wide}
                        hasWorkspaceHistory={hasWorkspaceHistory}
                        workspace={activeWorkspace}
                        defaultProject={defaultProject}
                        pendingRemoteApprovals={panelCounts.pendingApprovals}
                        runningRemoteChildren={panelCounts.runningChildren}
                        onOpenControlPanel={handleOpenControlPanel}
                        onChange={updateJob}
                        fresh={() => select()}
                      />
                    )}
                    {job?.kind !== 'terminal' && (
                      <AgentForm
                        key={
                          'form-' +
                          (job?.id ??
                            (hasWorkspaceHistory && nativeConv
                              ? `native:${nativeConv.source}:${nativeConv.id}`
                              : freshDraftKey(activeWorkspace, defaultProject)))
                        }
                        session={session}
                        hidden={tab !== 'agent'}
                        wide={wide}
                        catalog={catalog}
                        job={job}
                        hasWorkspaceHistory={hasWorkspaceHistory}
                        workspace={activeWorkspace}
                        nativeConv={hasWorkspaceHistory ? nativeConv : undefined}
                        onNativeContinued={handleNativeContinued}
                        selection={selection}
                        setSelection={(s) => {
                          if (job && job.agent !== s.agent) select();
                          setSelection(s);
                        }}
                        attachments={attachments}
                        setAttachments={setAttachments}
                        prompt={prompt}
                        setPrompt={setPrompt}
                        guard={guard}
                        select={select}
                        directPick={directPick}
                        setDirectPick={setDirectPick}
                        mentionMode={mentionMode}
                        setMentionMode={setMentionMode}
                        controlDraft={controlDraft}
                        setControlDraft={setControlDraft}
                        bindingVerification={remoteSnapshot ? bindingVerification : undefined}
                        revokingBinding={revokingBinding}
                        pendingApprovalsCount={panelCounts.pendingApprovals}
                        runningChildrenCount={panelCounts.runningChildren}
                        showControlDrawerTrigger={Boolean(remoteSnapshot && !showDesktopControlPanel)}
                        onOpenControlPanel={() => handleOpenControlPanel()}
                        onRevokeBinding={() => void handleRevokeBinding()}
                        onReauthorizeBinding={handleReauthorizeBinding}
                        onRetryVerifyBinding={() => setVerifyTick((n) => n + 1)}
                        clearDraft={clearDraft}
                      />
                    )}
                  </section>
                </div>

                {showDesktopControlPanel && job?.remote_target && (
                  <div className="h-full w-[24rem] shrink-0 border-l border-border/75 bg-sidebar/30 xl:w-[27rem]">
                    <ControlPanel
                      key={job.id}
                      session={session}
                      job={job}
                      verification={bindingVerification}
                      revoking={revokingBinding}
                      activeTab={panelTab}
                      onTabChange={setPanelTab}
                      onRevoke={() => void handleRevokeBinding()}
                      onRetryVerify={() => setVerifyTick((n) => n + 1)}
                      onCountsChange={setPanelCounts}
                      onClose={() => setPanelCollapsed(true)}
                    />
                  </div>
                )}

                {remoteSnapshot && !panelWide && job?.remote_target && (
                  <Sheet open={controlDrawer} onOpenChange={setControlDrawer}>
                    <SheetContent
                      side="right"
                      showCloseButton={false}
                      className="gap-0 p-0 data-[side=right]:w-[min(94vw,26rem)] data-[side=right]:sm:max-w-md"
                    >
                      <SheetTitle className="sr-only">跨设备联动控制面板</SheetTitle>
                      <SheetDescription className="sr-only">
                        查看目标机子任务、审批队列、工具时间线与 Git 变更
                      </SheetDescription>
                      <ControlPanel
                        key={job.id}
                        session={session}
                        job={job}
                        verification={bindingVerification}
                        revoking={revokingBinding}
                        activeTab={panelTab}
                        onTabChange={setPanelTab}
                        onRevoke={() => void handleRevokeBinding()}
                        onRetryVerify={() => setVerifyTick((n) => n + 1)}
                        onCountsChange={setPanelCounts}
                        onClose={() => setControlDrawer(false)}
                      />
                    </SheetContent>
                  </Sheet>
                )}
              </TabsContent>
              <TabsContent value="terminal" className="h-full min-h-56">
                <ShellView
                  session={session}
                  displayName={displayName}
                  shell={shell}
                  hasWorkspaceHistory={hasWorkspaceHistory}
                  workspace={activeWorkspace}
                  defaultProject={defaultProject}
                  onChange={updateShell}
                  guard={guard}
                  onOpen={select}
                />
              </TabsContent>
              <TabsContent
                value="files"
                className="mx-auto w-full max-w-4xl p-4 pb-[max(1.5rem,env(safe-area-inset-bottom))] sm:px-8 sm:py-6"
              >
                <Files
                  session={session}
                  displayName={displayName}
                  attach={attach}
                  nonDefaultWorkspace={nonDefaultWorkspace}
                />
              </TabsContent>
            </>
          )}
        </div>
      </Tabs>
    </main>
  );
}
