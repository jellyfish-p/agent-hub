import { useCallback, useEffect, useEffectEvent, useLayoutEffect, useRef, useState } from 'react';
import { useLocation } from 'react-router';
import { usePageNavigation, workspacePath } from './routes';
import { type Receipt, type Remote } from '../../packages/protocol/remote.js';
import { JobDisplay } from './JobDisplay';
import { AgentForm } from './AgentForm';
import { ControlPanel, type ControlPanelCounts, type ControlPanelTab } from './ControlPanel';
import {
  canWebApproveJob,
  defaultControlDraft,
  revokeBindingSafe,
  verifyBindingWithCatalog,
  type ApprovalSummary,
  type BindingVerification,
  type ControlDraft,
} from './control';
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
  History,
  LayoutGrid,
  LogOut,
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
const smScreen = window.matchMedia('(min-width: 640px)');

type JobListCursor = { id: string; started: number };
type JobListPage = { items: Job[]; more: boolean; cursor?: JobListCursor };
const MAX_COUNT_JOB_PAGES = 10;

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
  const [sm, setSm] = useState(smScreen.matches);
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
    const resizeSm = () => setSm(smScreen.matches);
    wideScreen.addEventListener('change', resize);
    panelScreen.addEventListener('change', resizePanel);
    smScreen.addEventListener('change', resizeSm);
    return () => {
      wideScreen.removeEventListener('change', resize);
      panelScreen.removeEventListener('change', resizePanel);
      smScreen.removeEventListener('change', resizeSm);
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
  const hasApproval = fleet.devices.some(
    (device) =>
      device.online &&
      fleet.status(device.name)?.jobs.some((item) => canWebApproveJob(item, remote.cfg.name)),
  );
  const selected = devices.find((device) => device.name === target);
  const displayName = selected?.alias || target;
  const [rows, setRows] = useState<Job[]>([]);
  const [refresh, setRefresh] = useState(0);
  const [windows, setWindows] = useState<Job[]>([]);
  const terminal = tab === 'terminal';
  const historyName = terminal ? '终端窗口' : '任务历史';
  const [lookup, setLookup] = useState('');
  const activePage = useRef<() => boolean>(() => false);
  const updateJob = useCallback(
    (latest: Job) => {
      setJob((active) =>
        active?.id === latest.id && active.version !== latest.version ? latest : active,
      );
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
  const [revokingBindingId, setRevokingBindingId] = useState<string | null>(null);
  const unconfirmedRevokes = useRef<Set<string>>(new Set());
  const confirmedRevokes = useRef<Set<string>>(new Set());
  const revokeInFlight = useRef<Set<string>>(new Set());

  const bindingId = remoteSnapshot?.binding_id ?? '';
  const bindingTarget = remoteSnapshot?.target ?? '';
  const revokingBinding = Boolean(bindingId && revokingBindingId === bindingId);

  // Never expose a previous job's verification state while the active job/binding is switching.
  const bindingVerification: BindingVerification = !remoteSnapshot
    ? { status: 'verifying' }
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
    const snapshot = remoteSnapshot;
    const setScoped = (verification: BindingVerification) =>
      setBindingState({
        bindingId: snapshot.binding_id,
        target: snapshot.target,
        verification,
      });
    if (confirmedRevokes.current.has(snapshot.binding_id)) {
      setScoped({
        status: 'revoked',
        binding: snapshot,
        reason: '已解除绑定，不再接受新操作；已启动的子任务仍可在联动面板中查看与停止',
      });
      return;
    }
    if (!remoteTargetOnline) {
      if (unconfirmedRevokes.current.has(snapshot.binding_id)) {
        setScoped({
          status: 'revoke_unconfirmed',
          binding: snapshot,
          reason: '目标设备离线，绑定撤销尚未确认，恢复连接后将自动重发解除请求',
        });
      } else {
        setScoped({
          status: 'offline',
          binding: snapshot,
          reason: '目标设备离线，已暂停新操作，恢复在线后将自动核验绑定状态',
        });
      }
      return;
    }
    let cancelled = false;
    // Prefer re-sending idempotent control.revoke on reconnect instead of inferring revoke from
    // an ambiguous catalog lookup failure (e.g. network timeout).
    if (unconfirmedRevokes.current.has(snapshot.binding_id)) {
      setScoped({
        status: 'revoke_unconfirmed',
        binding: snapshot,
        reason: '目标设备已恢复连接，正在重新发送解除绑定请求…',
      });
      if (revokeInFlight.current.has(snapshot.binding_id)) return;
      revokeInFlight.current.add(snapshot.binding_id);
      setRevokingBindingId(snapshot.binding_id);
      void revokeBindingSafe(remote, snapshot, true)
        .then((outcome) => {
          if (outcome.status === 'revoked') {
            unconfirmedRevokes.current.delete(snapshot.binding_id);
            confirmedRevokes.current.add(snapshot.binding_id);
            if (!cancelled) {
              setScoped({
                status: 'revoked',
                binding: snapshot,
                reason: '已确认解除绑定，不再接受新操作；已启动的子任务仍可在联动面板中查看与停止',
              });
              toast('已确认解除跨设备绑定');
            }
            return;
          }
          unconfirmedRevokes.current.add(snapshot.binding_id);
          if (!cancelled) {
            setScoped({
              status: 'revoke_unconfirmed',
              binding: snapshot,
              reason: outcome.error || '重新发送解除绑定未获确认，请稍后点击「重试解除」',
            });
          }
        })
        .finally(() => {
          revokeInFlight.current.delete(snapshot.binding_id);
          setRevokingBindingId((curr) => (curr === snapshot.binding_id ? null : curr));
        });
      return () => {
        cancelled = true;
      };
    }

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
      if (cancelled) return;
      const matched =
        result.binding &&
        result.binding.binding_id === snapshot.binding_id &&
        result.binding.target === snapshot.target
          ? result.binding
          : undefined;
      // Never mark an unconfirmed revoke as confirmed based on a lookup failure (incl. network error).
      if (unconfirmedRevokes.current.has(snapshot.binding_id)) {
        setScoped({
          status: 'revoke_unconfirmed',
          binding: result.status === 'valid' && matched ? matched : snapshot,
          reason:
            result.status === 'valid' && matched
              ? '目标机已恢复连接，但此绑定仍处于有效状态，请点击「重试解除」确认撤销'
              : '绑定撤销尚未确认，请点击「重试解除」以确认撤销',
        });
        return;
      }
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
  }, [bindingId, bindingTarget, remoteTargetOnline, remote, verifyTick]);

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
    if (!remoteSnapshot || revokingBinding || revokeInFlight.current.has(remoteSnapshot.binding_id))
      return;
    const snapshot = remoteSnapshot;
    revokeInFlight.current.add(snapshot.binding_id);
    setRevokingBindingId(snapshot.binding_id);
    try {
      const outcome = await revokeBindingSafe(remote, snapshot, remoteTargetOnline);
      if (outcome.status === 'revoked') {
        unconfirmedRevokes.current.delete(snapshot.binding_id);
        confirmedRevokes.current.add(snapshot.binding_id);
        setBindingState((prev) =>
          prev.bindingId && (prev.bindingId !== snapshot.binding_id || prev.target !== snapshot.target)
            ? prev
            : {
                bindingId: snapshot.binding_id,
                target: snapshot.target,
                verification: {
                  status: 'revoked',
                  binding: snapshot,
                  reason: '已解除绑定，不再接受新操作；已启动的子任务仍可在联动面板中查看与停止',
                },
              },
        );
        toast('已解除跨设备绑定');
      } else {
        unconfirmedRevokes.current.add(snapshot.binding_id);
        setBindingState((prev) =>
          prev.bindingId && (prev.bindingId !== snapshot.binding_id || prev.target !== snapshot.target)
            ? prev
            : {
                bindingId: snapshot.binding_id,
                target: snapshot.target,
                verification: {
                  status: 'revoke_unconfirmed',
                  binding: snapshot,
                  reason: outcome.error || '撤销尚未确认，目标恢复连接后将自动重发解除请求',
                },
              },
        );
        toast(outcome.error || '绑定撤销尚未确认');
      }
    } finally {
      revokeInFlight.current.delete(snapshot.binding_id);
      setRevokingBindingId((curr) => (curr === snapshot.binding_id ? null : curr));
    }
  }, [remoteSnapshot, revokingBinding, remote, remoteTargetOnline, toast]);

  const handleReauthorizeBinding = useCallback(
    (seed: Pick<ControlDraft, 'target' | 'workspace'>) => {
      select();
      setControlDraft({
        ...defaultControlDraft(),
        target: seed.target,
        workspace: seed.workspace,
      });
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [setControlDraft],
  );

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
    if (
      job?.remote_target ||
      job?.binding_id ||
      (!job && !nativeConv && selection?.agent === 'claude' && controlDraft.target)
    ) {
      return toast('跨设备严格远程模式下不支持添加本机附件');
    }
    const freshKey = freshDraftKey(activeWorkspace, defaultProject);
    const files =
      job?.kind === 'terminal'
        ? (memory.get(target)?.drafts.get(freshKey)?.attachments ?? [])
        : attachments;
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
      <div className="flex h-14 shrink-0 items-center gap-2.5 px-4 text-lg font-semibold tracking-tight">
        <button
          type="button"
          onClick={() => {
            setDrawer(false);
            fleet.showOverview();
          }}
          className="flex min-w-0 items-center gap-2.5 rounded-lg py-1 text-left transition-opacity outline-none hover:opacity-80 focus-visible:ring-2 focus-visible:ring-ring"
          title="返回跨设备总览"
        >
          <img className="size-7" src="/icon.svg" alt="" />
          Agent Hub
        </button>
      </div>
      <FleetRail onNavigate={() => setDrawer(false)} />
      <Separator />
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
          <div className="flex items-center justify-between px-4 pt-2 pb-1">
            <h2 className="text-sm font-medium">{historyName}</h2>
            <Button
              id="refresh"
              size="sm"
              variant="ghost"
              className="text-muted-foreground"
              aria-label="刷新设备和历史"
              onClick={() => refreshAll().catch((e) => toast(message(e)))}
            >
              <RefreshCw />
              刷新
            </Button>
          </div>
          <form
            id="lookup"
            className="px-3 pb-3"
            onSubmit={(e) => {
              e.preventDefault();
              void find();
            }}
          >
            <InputGroup className="h-10 bg-background/80">
              <InputGroupInput
                id="jobID"
                aria-label={terminal ? '窗口 ID' : '任务 ID'}
                placeholder={terminal ? '输入窗口 ID 或前几位' : '粘贴完整任务 ID'}
                maxLength={32}
                required
                value={lookup}
                onChange={(e) => setLookup(e.target.value)}
              />
              <InputGroupAddon align="inline-end">
                <InputGroupButton
                  type="submit"
                  aria-label={terminal ? '查找窗口' : '查找任务'}
                  size="icon-sm"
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
            <div className="flex flex-col gap-1.5 px-3 py-1">
              {!history.length && (
                <p className="py-8 text-center text-sm text-muted-foreground">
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
                    className="h-auto w-full flex-col items-start gap-1.5 rounded-xl p-3 text-left aria-current:bg-background aria-current:shadow-xs"
                    onClick={() => select(row)}
                  >
                    <span className="flex w-full items-center gap-2 font-semibold">
                      {(row.interactive || isCommand) && (
                        <SquareTerminal className="size-3.5 shrink-0 text-muted-foreground" />
                      )}
                      <span className={cn('truncate', isCommand && 'font-mono text-[13px]')}>
                        {row.title}
                      </span>
                      {row.interactive && (
                        <code className="ml-auto text-[11px] font-normal text-muted-foreground">
                          {row.id.slice(0, 7)}
                        </code>
                      )}
                    </span>
                    <span className="flex w-full items-center gap-1.5 text-xs text-muted-foreground">
                      <span
                        aria-hidden="true"
                        className={cn(
                          'size-2 shrink-0 rounded-full bg-muted-foreground/50',
                          row.state === 'running' && 'bg-emerald-600',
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
                        <span className="ml-auto">{shellTime(row)}</span>
                      ) : (
                        <code className="ml-auto text-[11px]">{row.id.slice(0, 7)}</code>
                      )}
                    </span>
                    {row.kind === 'agent' && (
                      <ModelLabel
                        className="w-full text-left text-xs text-accent-foreground"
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
      <Separator />
      <div className="flex items-center justify-between gap-2 p-3 pb-[max(.75rem,env(safe-area-inset-bottom))]">
        <span id="identity" className="flex min-w-0 items-center gap-2 pl-2 text-sm">
          <UserRound className="size-4 shrink-0 text-muted-foreground" />
          <span className="truncate" title={remote.cfg.name}>
            账号 · {remote.cfg.name}
          </span>
        </span>
        <Button id="logout" variant="ghost" size="sm" onClick={logout}>
          <LogOut />
          退出登录
        </Button>
      </div>
    </aside>
  );

  return (
    <main id="work" className="flex h-dvh overflow-hidden">
      {wide && <div className="w-64 shrink-0 border-r xl:w-70">{rail}</div>}
      <Tabs
        value={tab}
        onValueChange={(next) => switchTab(next as Tab)}
        className="min-w-0 flex-1 gap-0"
      >
        <header className="shrink-0 border-b">
          <div className="flex items-center gap-2 px-3 py-3 sm:gap-3 sm:px-7 sm:py-4">
            {!wide && (
              <Sheet open={drawer} onOpenChange={setDrawer}>
                <SheetTrigger asChild>
                  <Button
                    id="historyButton"
                    variant="outline"
                    aria-label={hasApproval ? `${historyName}（有待审批任务）` : historyName}
                    className="relative h-9 max-[420px]:w-9 max-[420px]:px-0"
                  >
                    <History />
                    <span className="max-[420px]:sr-only">历史</span>
                    {hasApproval && (
                      <span
                        aria-hidden="true"
                        className="absolute top-1.5 right-1.5 size-2 rounded-full bg-amber-600 ring-2 ring-background"
                      />
                    )}
                  </Button>
                </SheetTrigger>
                <SheetContent side="left" className="gap-0 data-[side=left]:w-[min(90vw,20rem)]">
                  <SheetTitle className="sr-only">{historyName}</SheetTitle>
                  <SheetDescription className="sr-only">
                    {terminal ? '查看历史窗口或连接运行中的终端' : '查找或选择要继续查看的任务'}
                  </SheetDescription>
                  {rail}
                </SheetContent>
              </Sheet>
            )}
            <Button
              id="showOverview"
              type="button"
              variant="outline"
              aria-label="返回总览"
              title="返回总览"
              className="h-9 shrink-0 gap-1.5 px-2.5 max-[460px]:w-9 max-[460px]:px-0"
              onClick={() => fleet.showOverview()}
            >
              <LayoutGrid className="size-4" aria-hidden="true" />
              <span className="max-[460px]:sr-only">总览</span>
            </Button>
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
            <Badge
              id="connection"
              variant="secondary"
              role="status"
              className={cn(
                'h-6 shrink-0 gap-1.5 rounded-full border border-border/80 bg-muted/70 px-2.5 text-xs font-medium text-muted-foreground',
                online && 'border-emerald-600/20 bg-emerald-500/10 text-emerald-800',
              )}
            >
              <span
                aria-hidden="true"
                className={cn('size-1.5 rounded-full bg-muted-foreground', online && 'bg-emerald-600')}
              />
              {!connected ? '已断开' : online ? '在线' : '离线'}
            </Badge>
            {sm && (
              <WorkspacePicker
                session={session}
                enabled={hasWorkspaceHistory}
                defaultProject={defaultProject}
                activeWorkspace={activeWorkspace}
                onSelectWorkspace={handleSelectWorkspace}
              />
            )}
          </div>
          {!sm && hasWorkspaceHistory && available && defaultProject && (
            <div className="px-3 pb-2">
              <WorkspacePicker
                session={session}
                enabled={hasWorkspaceHistory}
                defaultProject={defaultProject}
                activeWorkspace={activeWorkspace}
                onSelectWorkspace={handleSelectWorkspace}
              />
            </div>
          )}
          <TabsList
            variant="line"
            aria-label="工作区"
            className="flex w-full px-3 group-data-horizontal/tabs:h-11 sm:w-fit sm:gap-4 sm:px-7"
          >
            {tabs.map(([key, name, Icon]) => (
              <TabsTrigger
                key={key}
                value={key}
                data-tab={key}
                className="px-2 font-semibold data-active:text-accent-foreground after:bg-accent-foreground group-data-horizontal/tabs:after:-bottom-1"
              >
                <Icon />
                {name}
              </TabsTrigger>
            ))}
          </TabsList>
        </header>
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
                      'mx-auto flex min-w-0 w-full max-w-5xl flex-col',
                      hasActiveThread
                        ? 'gap-1.5 px-3 pt-2 pb-[max(0.5rem,env(safe-area-inset-bottom))] sm:gap-2 sm:px-8 sm:pt-3.5 sm:pb-3.5'
                        : 'gap-2 p-4 pb-[max(1rem,env(safe-area-inset-bottom))] sm:gap-3 sm:px-8 sm:pt-6 sm:pb-6',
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
                  <div className="h-full w-[24rem] shrink-0 border-l xl:w-[27rem]">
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
