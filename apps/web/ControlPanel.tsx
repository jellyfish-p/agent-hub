import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  Activity,
  AlertTriangle,
  ArrowLeft,
  CheckCircle2,
  Clock,
  FileCode2,
  FileDiff,
  Folder,
  GitBranch,
  GitCommitHorizontal,
  LoaderCircle,
  Play,
  RefreshCw,
  Send,
  ShieldAlert,
  ShieldCheck,
  ShieldQuestion,
  Sparkles,
  Square,
  SquareTerminal,
  Unlink2,
  UserRound,
  X,
  XCircle,
} from 'lucide-react';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { ScrollArea } from '@/components/ui/scroll-area';
import { Separator } from '@/components/ui/separator';
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs';
import { Textarea } from '@/components/ui/textarea';
import { cn } from '@/lib/utils';
import { UnknownOperation } from '../../packages/protocol/remote.js';
import { selectionFor } from './agentSelection';
import { ApprovalMaterialDetails } from './ApprovalMaterialDetails';
import {
  bindingModeLabel,
  bindingStatusLabel,
  canApproveMaterial,
  formatExpiryRemaining,
  formatLimitation,
  formatUnknownOperationHint,
  fromBindingSpec,
  isTurnWideApproval,
  loadApprovalMaterial,
  mergeToolActivities,
  parseCommittedStatPaths,
  parseGitStatusPorcelain,
  remoteToolLabel,
  type ActivityPage,
  type ApprovalSummary,
  type BindingVerification,
  type GitHead,
  type GitPage,
  type GitStatusEntry,
  type LoadedApproval,
} from './control';
import { useFleet } from './fleet';
import { harnessName } from './harnesses';
import { RevokeBindingDialog } from './RemoteTargetBar';
import {
  labels,
  live,
  message,
  type Binding,
  type Job,
  type JobPage,
  type Session,
  type ToolActivity,
} from './types';
import { watch } from './watch';
import { basenameOf, formatMessageTime, formatUnixTime } from './workspacePath';

export type ControlPanelTab = 'jobs' | 'approvals' | 'activity' | 'git';

export type ControlPanelCounts = {
  pendingApprovals: number;
  reviewingApprovals: number;
  runningChildren: number;
};

type Props = {
  session: Session;
  job: Job;
  verification: BindingVerification;
  revoking: boolean;
  activeTab: ControlPanelTab;
  onTabChange: (tab: ControlPanelTab) => void;
  onRevoke: () => void;
  onRetryVerify: () => void;
  onCountsChange?: (counts: ControlPanelCounts) => void;
  onClose?: () => void;
};

const DEFAULT_REVIEW_PROMPT = '请只读审查当前工作区的代码变更，重点关注正确性、边界条件与潜在风险。';

const MAX_LIVE_REFRESH_PAGES = 4;
const MAX_LIVE_REFRESH_READS = 12;

type JobListCursor = { id: string; started: number };
type JobListPage = { items: Job[]; more: boolean; cursor?: JobListCursor };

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

function isJobListCursorProgress(prev: JobListCursor, next: JobListCursor): boolean {
  if (next.started > prev.started) return false;
  if (next.started === prev.started && next.id === prev.id) return false;
  return true;
}

export async function pollChildJobsWithLiveRefresh(
  peer: (method: 'job.list' | 'job.read', args: Record<string, unknown>) => Promise<unknown>,
  bindingId: string,
  getExistingJobs: () => Job[],
  signal: AbortSignal,
  opts?: { maxExtraPages?: number; maxFallbackReads?: number },
): Promise<{ firstPage: JobListPage; refreshedLive: Job[] } | null> {
  const maxExtraPages = opts?.maxExtraPages ?? MAX_LIVE_REFRESH_PAGES;
  const maxFallbackReads = opts?.maxFallbackReads ?? MAX_LIVE_REFRESH_READS;

  const rawFirst = (await peer('job.list', {
    binding_id: bindingId,
    page: true,
  })) as JobListPage | Job[] | null | undefined;
  if (signal.aborted) return null;
  const firstPage = normalizeJobListPage(rawFirst);

  const firstPageIds = new Set(firstPage.items.map((item) => item.id));
  const remainingLive = new Map<string, Job>();
  for (const item of getExistingJobs()) {
    if (live(item) && !firstPageIds.has(item.id)) {
      remainingLive.set(item.id, item);
    }
  }
  if (!remainingLive.size) {
    return { firstPage, refreshedLive: [] };
  }

  const refreshedLive: Job[] = [];
  const seenCursors = new Set<string>();
  let cursor = firstPage.more ? firstPage.cursor : undefined;
  let hasMore = firstPage.more;
  let pagesScanned = 0;

  while (
    !signal.aborted &&
    remainingLive.size > 0 &&
    hasMore &&
    cursor &&
    pagesScanned < maxExtraPages
  ) {
    let anyAtOrBeforeCursor = false;
    for (const item of remainingLive.values()) {
      if (item.started <= cursor.started) {
        anyAtOrBeforeCursor = true;
        break;
      }
    }
    if (!anyAtOrBeforeCursor) break;

    const cursorKey = `${cursor.started}\0${cursor.id}`;
    if (seenCursors.has(cursorKey)) break;
    seenCursors.add(cursorKey);

    const rawNext = (await peer('job.list', {
      binding_id: bindingId,
      page: true,
      cursor,
    })) as JobListPage | Job[] | null | undefined;
    if (signal.aborted) return null;

    pagesScanned++;
    const nextPage = normalizeJobListPage(rawNext);
    for (const item of nextPage.items) {
      if (remainingLive.has(item.id)) {
        refreshedLive.push(item);
        remainingLive.delete(item.id);
      }
    }

    if (!nextPage.more || !nextPage.cursor || !isJobListCursorProgress(cursor, nextPage.cursor)) {
      hasMore = false;
      cursor = undefined;
      break;
    }
    cursor = nextPage.cursor;
    hasMore = nextPage.more;
  }

  // Fallback to bounded job.read only for live children still beyond scanned pages (or non-paginated list).
  if (!signal.aborted && remainingLive.size > 0 && (hasMore || !firstPage.cursor)) {
    let reads = 0;
    for (const stale of remainingLive.values()) {
      if (signal.aborted || reads >= maxFallbackReads) break;
      if (cursor && stale.started > cursor.started) continue;
      reads++;
      try {
        const page = (await peer('job.read', {
          binding_id: bindingId,
          id: stale.id,
          tail_lines: 1,
        })) as JobPage | null | undefined;
        if (signal.aborted) return null;
        if (page?.status && page.status.id === stale.id) {
          refreshedLive.push(page.status);
          remainingLive.delete(stale.id);
        }
      } catch {
        if (signal.aborted) return null;
      }
    }
  }

  return signal.aborted ? null : { firstPage, refreshedLive };
}

function mergeChildJobs(existing: Job[], incoming: Job[]): Job[] {
  const byId = new Map<string, Job>();
  for (const item of existing) byId.set(item.id, item);
  for (const item of incoming) byId.set(item.id, item);
  return [...byId.values()].sort((a, b) => b.started - a.started || b.id.localeCompare(a.id));
}

export type ChildCreationOrigin = {
  bindingId?: string;
  selectedChildId?: string | null;
};

export function resolveSelectedChildOnCreate(
  currentSelectedId: string | null,
  originSelectedId: string | null | undefined,
  createdId: string,
): string | null {
  if (originSelectedId === undefined) return createdId;
  return currentSelectedId === originSelectedId ? createdId : currentSelectedId;
}

export function shouldClearChildDraftOnSettle(
  mounted: boolean,
  activeBindingId: string,
  requestBindingId: string,
  activeChildId: string,
  requestChildId: string,
): boolean {
  return mounted && activeBindingId === requestBindingId && activeChildId === requestChildId;
}

function actionLabel(action: string) {
  switch (action) {
    case 'remote.list':
      return '列出目录';
    case 'remote.write':
      return '写入文件';
    case 'remote.edit':
      return '编辑文件';
    case 'remote.delete':
      return '删除文件';
    case 'remote.move':
      return '移动 / 重命名';
    case 'remote.exec':
      return '执行命令';
    case 'job.input':
      return '发送进程输入';
    case 'agent.start':
      return '启动原生子代理';
    case 'agent.steer':
      return '向子代理追加指令';
    default:
      return action;
  }
}

export function activityStateLabel(state: ToolActivity['state']) {
  switch (state) {
    case 'running':
      return '执行中';
    case 'done':
      return '工具已返回';
    case 'failed':
      return '失败';
    case 'unknown':
      return '结果未知';
  }
}

export type WorkspaceGitStatusResult = {
  scope: string;
  text: string;
  nextCursor?: number;
  limitation?: string;
};

export type WorkspaceGitDiffState = {
  scope: string;
  snapshot: number;
  file: { path: string; staged: boolean } | null;
  text: string;
  cursor?: number;
  loading: boolean;
  error: string;
};

export function emptyWorkspaceGitDiff(scope: string, snapshot: number): WorkspaceGitDiffState {
  return { scope, snapshot, file: null, text: '', cursor: undefined, loading: false, error: '' };
}

export function applyWorkspaceGitDiffPage(
  prev: WorkspaceGitDiffState,
  req: { scope: string; snapshot: number; path: string; staged: boolean; cursor?: number },
  page: Pick<GitPage, 'text' | 'next_cursor'>,
): WorkspaceGitDiffState {
  if (req.cursor !== undefined) {
    const sameTarget =
      prev.scope === req.scope &&
      prev.snapshot === req.snapshot &&
      prev.file?.path === req.path &&
      prev.file?.staged === req.staged;
    if (!sameTarget) return prev;
    return {
      ...prev,
      text: prev.text + page.text,
      cursor: page.next_cursor,
      loading: false,
      error: '',
    };
  }
  return {
    scope: req.scope,
    snapshot: req.snapshot,
    file: { path: req.path, staged: req.staged },
    text: page.text,
    cursor: page.next_cursor,
    loading: false,
    error: '',
  };
}

export type WorkspaceGitStatusView = {
  kind:
    'offline' | 'error' | 'loading' | 'not_queried' | 'unavailable' | 'truncated' | 'dirty' | 'clean';
  canShowClean: boolean;
  notice?: string;
};

export function resolveWorkspaceGitStatus(input: {
  targetOnline: boolean;
  workspaceScope: string;
  loading: boolean;
  error: string;
  result: WorkspaceGitStatusResult | null;
  entryCount: number;
}): WorkspaceGitStatusView {
  const { targetOnline, workspaceScope, loading, error, result, entryCount } = input;
  const current = result && result.scope === workspaceScope ? result : null;
  if (!targetOnline) {
    return {
      kind: 'offline',
      canShowClean: false,
      notice: '目标设备离线，无法确认当前工作区 Git 状态，恢复在线后将自动查询。',
    };
  }
  if (error) {
    return { kind: 'error', canShowClean: false };
  }
  if (loading && !current) {
    return {
      kind: 'loading',
      canShowClean: false,
      notice: '正在读取当前工作区 Git 状态…',
    };
  }
  if (!current) {
    return {
      kind: 'not_queried',
      canShowClean: false,
      notice: '尚未完成当前工作区 Git 状态查询。',
    };
  }
  if (current.limitation) {
    return {
      kind: 'unavailable',
      canShowClean: false,
      notice: `限制说明：${formatLimitation(current.limitation)}`,
    };
  }
  if (entryCount > 0) {
    return { kind: 'dirty', canShowClean: false };
  }
  if (loading) {
    return {
      kind: 'loading',
      canShowClean: false,
      notice: '正在刷新当前工作区 Git 状态…',
    };
  }
  if (current.nextCursor !== undefined) {
    return {
      kind: 'truncated',
      canShowClean: false,
      notice: '工作区 Git 状态输出已截断，尚未加载完整，无法确认是否干净。',
    };
  }
  if (current.text.trim().length > 0) {
    return {
      kind: 'unavailable',
      canShowClean: false,
      notice: '工作区 Git 状态返回了无法解析的内容，无法确认是否干净。',
    };
  }
  return {
    kind: 'clean',
    canShowClean: true,
    notice: '当前目标工作区干净，无未提交变更。',
  };
}

export type CommittedGitResult = {
  scope: string;
  jobId: string;
  page: GitPage;
};

export function hasValidGitHead(head?: GitHead): boolean {
  return Boolean(head && !head.error && (head.commit || head.branch));
}

export function formatGitHeadLabel(head?: GitHead, role: 'before' | 'after' = 'before'): string {
  if (!hasValidGitHead(head)) return 'HEAD 不可用';
  const branch = head!.branch || '分离 HEAD';
  const commit = head!.commit ? head!.commit.slice(0, 7) : role === 'before' ? '空树' : '无提交';
  return `${branch}@${commit}`;
}

export type CommittedDiffEmptyState = {
  kind: 'no_changes' | 'truncated' | 'missing_head' | 'limited';
  canShowNoChanges: boolean;
  notice: string;
};

export function selectCommittedGitPage(
  result: CommittedGitResult | null,
  workspaceScope: string,
  activeJobId: string,
): GitPage | null {
  if (!result || !activeJobId) return null;
  return result.scope === workspaceScope && result.jobId === activeJobId ? result.page : null;
}

export function resolveCommittedDiffEmpty(page: GitPage): CommittedDiffEmptyState {
  if (page.next_cursor !== undefined) {
    return {
      kind: 'truncated',
      canShowNoChanges: false,
      notice: '提交差异摘要尚未加载完整，请加载更多后再确认。',
    };
  }
  if (!hasValidGitHead(page.before) || !hasValidGitHead(page.after)) {
    return {
      kind: 'missing_head',
      canShowNoChanges: false,
      notice: '缺少有效的前后 HEAD 快照，无法确认该子任务是否有提交变更。',
    };
  }
  if (page.limitation) {
    return {
      kind: 'limited',
      canShowNoChanges: false,
      notice: '受上述限制影响，无法依据空内容判定该子任务无提交变更。',
    };
  }
  return {
    kind: 'no_changes',
    canShowNoChanges: true,
    notice: '该子任务运行前后 HEAD 提交树无变更。',
  };
}

function DiffLines({ text }: { text: string }) {
  if (!text) {
    return <p className="py-4 text-center text-xs text-muted-foreground">暂无差异内容</p>;
  }
  const lines = text.split('\n');
  return (
    <pre
      dir="ltr"
      className="overflow-x-auto rounded-xl border border-border/80 bg-background p-2.5 font-mono text-[11px] leading-5"
    >
      {lines.map((line, i) => {
        const cls =
          line.startsWith('+++') || line.startsWith('---')
            ? 'font-semibold text-foreground'
            : line.startsWith('@@')
              ? 'bg-secondary/70 text-accent-foreground'
              : line.startsWith('+')
                ? 'bg-primary/10 text-primary'
                : line.startsWith('-')
                  ? 'bg-destructive/10 text-destructive'
                  : 'text-foreground/85';
        return (
          <div key={i} className={cn('px-1 whitespace-pre-wrap wrap-anywhere', cls)}>
            {line || ' '}
          </div>
        );
      })}
    </pre>
  );
}

export function ControlPanel({
  session,
  job,
  verification,
  revoking,
  activeTab,
  onTabChange,
  onRevoke,
  onRetryVerify,
  onCountsChange,
  onClose,
}: Props) {
  const { remote, target: orchestrator, available: orchestratorAvailable, toast } = session;
  const fleet = useFleet();
  const snapshot = job.remote_target!;
  const verifiedBinding =
    verification.binding &&
    verification.binding.binding_id === snapshot.binding_id &&
    verification.binding.target === snapshot.target
      ? verification.binding
      : undefined;
  const effectiveStatus =
    verification.binding && !verifiedBinding
      ? 'verifying'
      : verification.status === 'valid' && !verifiedBinding
        ? 'verifying'
        : verification.status;
  const binding = verifiedBinding ?? snapshot;
  const targetDevice = fleet.devices.find((d) => d.name === binding.target);
  const targetCatalog = fleet.catalog(binding.target);
  const targetOnline = fleet.connected && Boolean(targetDevice?.online);
  const targetLabel = targetDevice?.alias || binding.target;
  const bindingValid = effectiveStatus === 'valid' && Boolean(verifiedBinding);
  const { mode } = fromBindingSpec(binding);
  const isYolo = mode === 'yolo';
  const sharedOwner = job.owner && job.owner !== remote.cfg.name ? job.owner : '';

  const [refreshTick, setRefreshTick] = useState(0);
  const [revokeDialogOpen, setRevokeDialogOpen] = useState(false);
  const [unknownOp, setUnknownOp] = useState<{ id: string; text: string } | null>(null);
  const [nowMs, setNowMs] = useState(() => Date.now());

  // Child jobs state
  const [childJobs, setChildJobs] = useState<Job[]>([]);
  const [jobsCursor, setJobsCursor] = useState<JobListCursor | undefined>();
  const [jobsMore, setJobsMore] = useState(false);
  const [jobsLoadingMore, setJobsLoadingMore] = useState(false);
  const [jobsError, setJobsError] = useState('');
  const [selectedChildId, setSelectedChildId] = useState<string | null>(null);
  const [stoppingIds, setStoppingIds] = useState<Set<string>>(() => new Set());
  const [reviewOpen, setReviewOpen] = useState(false);
  const [reviewPrompt, setReviewPrompt] = useState(DEFAULT_REVIEW_PROMPT);
  const [reviewModel, setReviewModel] = useState('');
  const [reviewEffort, setReviewEffort] = useState('');
  const [startingReview, setStartingReview] = useState(false);
  const loadedMoreJobsRef = useRef(false);
  const childJobsRef = useRef<Job[]>([]);
  const activeBindingIdRef = useRef(binding.binding_id);

  // Approvals state
  const [approvals, setApprovals] = useState<ApprovalSummary[]>([]);
  const [approvalsError, setApprovalsError] = useState('');
  const [selectedApprovalId, setSelectedApprovalId] = useState<string | null>(null);
  const [loadedMaterials, setLoadedMaterials] = useState<Record<string, LoadedApproval>>({});
  const [loadingApprovalId, setLoadingApprovalId] = useState<string | null>(null);
  const [decidingId, setDecidingId] = useState<string | null>(null);
  const approvalReqRef = useRef<Record<string, number>>({});

  // Activity timeline state
  const [timeline, setTimeline] = useState<ToolActivity[]>(() => job.activity ?? []);
  const [activityCursor, setActivityCursor] = useState<number>(0);
  const [activityMore, setActivityMore] = useState(false);
  const [activityLoadingMore, setActivityLoadingMore] = useState(false);
  const [activityError, setActivityError] = useState('');

  // Git state
  const workspaceQueryKey = `${binding.target}\0${binding.binding_id}\0${binding.workspace}`;
  const [gitSection, setGitSection] = useState<'workspace' | 'committed'>('workspace');
  const [gitStatusResult, setGitStatusResult] = useState<WorkspaceGitStatusResult | null>(null);
  const [gitStatusLoading, setGitStatusLoading] = useState(false);
  const [gitStatusErrorState, setGitStatusErrorState] = useState<{
    scope: string;
    message: string;
  } | null>(null);
  const [gitDiff, setGitDiff] = useState<WorkspaceGitDiffState>(() =>
    emptyWorkspaceGitDiff(workspaceQueryKey, 0),
  );

  // Committed git diff state
  const [committedJobId, setCommittedJobId] = useState('');
  const [committedResult, setCommittedResult] = useState<CommittedGitResult | null>(null);
  const [committedLoading, setCommittedLoading] = useState(false);
  const [committedErrorState, setCommittedErrorState] = useState<{
    scope: string;
    jobId: string;
    message: string;
  } | null>(null);
  const [committedFileJobId, setCommittedFileJobId] = useState('');
  const [committedFilePath, setCommittedFilePath] = useState('');
  const [committedFileDiff, setCommittedFileDiff] = useState('');
  const [committedFileCursor, setCommittedFileCursor] = useState<number | undefined>();
  const [committedFileLoading, setCommittedFileLoading] = useState(false);
  const [committedFileError, setCommittedFileError] = useState('');
  const gitReqRef = useRef({ status: 0, diff: 0, committed: 0, committedFile: 0 });
  const gitStatusSnapshotRef = useRef(0);
  const activeWorkspaceKeyRef = useRef(workspaceQueryKey);
  const activeCommittedJobIdRef = useRef('');

  const invalidateWorkspaceGitDiff = useCallback((bumpSnapshot = false) => {
    if (bumpSnapshot) gitStatusSnapshotRef.current++;
    gitReqRef.current.diff++;
    setGitDiff(emptyWorkspaceGitDiff(activeWorkspaceKeyRef.current, gitStatusSnapshotRef.current));
  }, []);

  // Tick every 5s to keep approval expiry countdowns fresh.
  useEffect(() => {
    const timer = window.setInterval(() => setNowMs(Date.now()), 5000);
    return () => window.clearInterval(timer);
  }, []);

  // Seed default codex review model/effort when target catalog loads.
  const codexEntry = targetCatalog?.agents?.codex;
  const codexSelection = useMemo(
    () => (targetCatalog && codexEntry ? selectionFor(targetCatalog, 'codex') : undefined),
    [targetCatalog, codexEntry],
  );
  useEffect(() => {
    if (!reviewModel && codexSelection?.model) {
      setReviewModel(codexSelection.model);
      setReviewEffort(codexSelection.effort);
    }
  }, [codexSelection, reviewModel]);

  useEffect(() => {
    childJobsRef.current = childJobs;
  }, [childJobs]);

  // Reset per-binding local states if binding changes.
  useEffect(() => {
    activeBindingIdRef.current = binding.binding_id;
    loadedMoreJobsRef.current = false;
    childJobsRef.current = [];
    approvalReqRef.current = {};
    setChildJobs([]);
    setJobsCursor(undefined);
    setJobsMore(false);
    setJobsLoadingMore(false);
    setJobsError('');
    setSelectedChildId(null);
    setApprovals([]);
    setApprovalsError('');
    setSelectedApprovalId(null);
    setLoadedMaterials({});
    setLoadingApprovalId(null);
    setTimeline(job.activity ?? []);
    setActivityCursor(0);
    setActivityMore(false);
    setUnknownOp(null);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [binding.binding_id, job.id]);

  // Reset Git states and invalidate in-flight Git requests when workspace/binding changes.
  useEffect(() => {
    activeWorkspaceKeyRef.current = workspaceQueryKey;
    gitStatusSnapshotRef.current++;
    const reqs = gitReqRef.current;
    reqs.status++;
    reqs.diff++;
    reqs.committed++;
    reqs.committedFile++;
    setGitStatusResult(null);
    setGitStatusLoading(false);
    setGitStatusErrorState(null);
    setGitDiff(emptyWorkspaceGitDiff(workspaceQueryKey, gitStatusSnapshotRef.current));
    setCommittedJobId('');
    setCommittedResult(null);
    setCommittedLoading(false);
    setCommittedErrorState(null);
    setCommittedFileJobId('');
    setCommittedFilePath('');
    setCommittedFileDiff('');
    setCommittedFileCursor(undefined);
    setCommittedFileLoading(false);
    setCommittedFileError('');
  }, [workspaceQueryKey]);

  // Invalidate any in-flight Git requests when switching Git sections or unmounting.
  useEffect(() => {
    const reqs = gitReqRef.current;
    reqs.status++;
    reqs.diff++;
    reqs.committed++;
    reqs.committedFile++;
    setGitStatusLoading(false);
    setGitDiff((prev) => (prev.loading ? { ...prev, loading: false } : prev));
    setCommittedLoading(false);
    setCommittedFileLoading(false);
    return () => {
      reqs.status++;
      reqs.diff++;
      reqs.committed++;
      reqs.committedFile++;
    };
  }, [gitSection]);

  // Invalidate Git requests and workspace diff snapshot if target goes offline / reconnects.
  useEffect(() => {
    if (targetOnline) return;
    const reqs = gitReqRef.current;
    reqs.status++;
    reqs.committed++;
    reqs.committedFile++;
    setGitStatusResult(null);
    setGitStatusLoading(false);
    setGitStatusErrorState(null);
    invalidateWorkspaceGitDiff(true);
    setCommittedLoading(false);
    setCommittedFileLoading(false);
  }, [targetOnline, invalidateWorkspaceGitDiff]);

  // Merge immediate snapshot activity from parent job status updates.
  useEffect(() => {
    if (job.activity?.length) {
      setTimeline((prev) => mergeToolActivities(prev, job.activity!));
    }
  }, [job.activity]);

  // Poll child jobs on target (works even after revoke so active processes can be viewed & stopped).
  useEffect(() => {
    if (!targetOnline) return;
    const requestBindingId = binding.binding_id;
    return watch(
      async (signal) => {
        const result = await pollChildJobsWithLiveRefresh(
          (method, args) => remote.peer(binding.target, method, args),
          requestBindingId,
          () => childJobsRef.current,
          signal,
        );
        if (!result || signal.aborted || activeBindingIdRef.current !== requestBindingId) return;
        const updates =
          result.refreshedLive.length > 0
            ? [...result.firstPage.items, ...result.refreshedLive]
            : result.firstPage.items;
        setChildJobs((prev) =>
          loadedMoreJobsRef.current
            ? mergeChildJobs(prev, updates)
            : result.refreshedLive.length > 0
              ? mergeChildJobs(result.firstPage.items, result.refreshedLive)
              : result.firstPage.items,
        );
        if (!loadedMoreJobsRef.current) {
          setJobsMore(result.firstPage.more);
          setJobsCursor(result.firstPage.cursor);
        }
        setJobsError('');
        return 2500;
      },
      (err) => {
        if (activeBindingIdRef.current === requestBindingId) setJobsError(err);
      },
    );
  }, [targetOnline, remote, binding.target, binding.binding_id, refreshTick]);

  async function loadMoreChildJobs() {
    if (!targetOnline || jobsLoadingMore || !jobsMore || !jobsCursor) return;
    const requestBindingId = binding.binding_id;
    const requestCursor = jobsCursor;
    setJobsLoadingMore(true);
    try {
      const raw = await remote.peer<JobListPage | Job[]>(binding.target, 'job.list', {
        binding_id: requestBindingId,
        page: true,
        cursor: requestCursor,
      });
      if (activeBindingIdRef.current !== requestBindingId) return;
      const page = normalizeJobListPage(raw);
      const progressed = Boolean(page.cursor && isJobListCursorProgress(requestCursor, page.cursor));
      loadedMoreJobsRef.current = true;
      if (page.items.length) {
        setChildJobs((prev) => mergeChildJobs(prev, page.items));
      }
      setJobsMore(Boolean(page.more && progressed));
      setJobsCursor(page.more && progressed ? page.cursor : undefined);
      setJobsError('');
    } catch (error) {
      if (activeBindingIdRef.current === requestBindingId) {
        setJobsError(message(error));
      }
    } finally {
      if (activeBindingIdRef.current === requestBindingId) {
        setJobsLoadingMore(false);
      }
    }
  }

  // Poll approval queue on target.
  useEffect(() => {
    if (!targetOnline) return;
    return watch(
      async (signal) => {
        const list = await remote.peer<ApprovalSummary[]>(binding.target, 'approval.list', {
          binding_id: binding.binding_id,
        });
        if (signal.aborted) return;
        setApprovals(Array.isArray(list) ? list : []);
        setApprovalsError('');
        return 2200;
      },
      (err) => setApprovalsError(err),
    );
  }, [targetOnline, remote, binding.target, binding.binding_id, refreshTick]);

  // Poll resumable tool activity timeline on orchestrator.
  const activityCursorRef = useRef(0);
  useEffect(() => {
    activityCursorRef.current = activityCursor;
  }, [activityCursor]);
  const jobLive = live(job);

  useEffect(() => {
    if (!orchestratorAvailable) return;
    return watch(
      async (signal) => {
        const page = await remote.peer<ActivityPage>(orchestrator, 'job.activity', {
          id: job.id,
          ...(activityCursorRef.current > 0 ? { cursor: activityCursorRef.current } : {}),
        });
        if (signal.aborted) return;
        if (page?.items?.length) {
          setTimeline((prev) => mergeToolActivities(prev, page.items));
        }
        if (typeof page?.cursor === 'number') {
          activityCursorRef.current = page.cursor;
          setActivityCursor(page.cursor);
        }
        setActivityMore(Boolean(page?.more));
        setActivityError('');
        return jobLive ? 2400 : 8000;
      },
      (err) => setActivityError(err),
    );
  }, [orchestratorAvailable, remote, orchestrator, job.id, jobLive, refreshTick]);

  async function loadMoreActivity() {
    if (!orchestratorAvailable || activityLoadingMore || !activityMore) return;
    setActivityLoadingMore(true);
    try {
      const page = await remote.peer<ActivityPage>(orchestrator, 'job.activity', {
        id: job.id,
        cursor: activityCursorRef.current,
      });
      if (page?.items?.length) setTimeline((prev) => mergeToolActivities(prev, page.items));
      if (typeof page?.cursor === 'number') {
        activityCursorRef.current = page.cursor;
        setActivityCursor(page.cursor);
      }
      setActivityMore(Boolean(page?.more));
      setActivityError('');
    } catch (error) {
      setActivityError(message(error));
    } finally {
      setActivityLoadingMore(false);
    }
  }

  // Report live counts back to Workspace / JobDisplay / RemoteTargetBar.
  const pendingApprovalsCount = useMemo(
    () => approvals.filter((item) => item.state === 'pending').length,
    [approvals],
  );
  const reviewingApprovalsCount = useMemo(
    () => approvals.filter((item) => item.state === 'reviewing').length,
    [approvals],
  );
  const runningChildrenCount = useMemo(() => childJobs.filter((item) => live(item)).length, [childJobs]);
  useEffect(() => {
    onCountsChange?.({
      pendingApprovals: pendingApprovalsCount,
      reviewingApprovals: reviewingApprovalsCount,
      runningChildren: runningChildrenCount,
    });
  }, [onCountsChange, pendingApprovalsCount, reviewingApprovalsCount, runningChildrenCount]);

  // Auto-select first pending approval when approvals tab opens or list changes.
  const activeApproval = useMemo(() => {
    if (!approvals.length) return undefined;
    return (
      approvals.find((item) => item.id === selectedApprovalId) ??
      approvals.find((item) => item.state === 'pending') ??
      approvals[0]
    );
  }, [approvals, selectedApprovalId]);

  const fetchApprovalDetail = useCallback(
    async (item: ApprovalSummary) => {
      if (!targetOnline || item.state !== 'pending') return;
      const requestBindingId = binding.binding_id;
      const seq = (approvalReqRef.current[item.id] ?? 0) + 1;
      approvalReqRef.current[item.id] = seq;
      setLoadingApprovalId(item.id);
      try {
        const loaded = await loadApprovalMaterial(
          remote,
          binding.target,
          item,
          undefined,
          requestBindingId,
        );
        if (activeBindingIdRef.current !== requestBindingId || approvalReqRef.current[item.id] !== seq) {
          return;
        }
        setLoadedMaterials((prev) => ({ ...prev, [item.id]: loaded }));
      } catch (error) {
        if (activeBindingIdRef.current !== requestBindingId || approvalReqRef.current[item.id] !== seq) {
          return;
        }
        setLoadedMaterials((prev) => ({
          ...prev,
          [item.id]: {
            id: item.id,
            action_digest: item.action_digest,
            rawText: '',
            pages: 0,
            complete: false,
            error: message(error),
          },
        }));
      } finally {
        if (approvalReqRef.current[item.id] === seq) {
          setLoadingApprovalId((curr) => (curr === item.id ? null : curr));
        }
      }
    },
    [remote, binding.target, binding.binding_id, targetOnline],
  );

  useEffect(() => {
    if (activeTab !== 'approvals' || !activeApproval || !targetOnline) return;
    // Backend only serves approval.get for `pending` items; skip `reviewing` to avoid error loops.
    if (activeApproval.state !== 'pending') return;
    const existing = loadedMaterials[activeApproval.id];
    // Cache any settled result (complete, mismatch, or fetch failure) until manual retry or new digest.
    if (existing && existing.action_digest === activeApproval.action_digest) {
      return;
    }
    if (loadingApprovalId === activeApproval.id) return;
    void fetchApprovalDetail(activeApproval);
  }, [activeTab, activeApproval, targetOnline, loadedMaterials, loadingApprovalId, fetchApprovalDetail]);

  async function decideApproval(item: ApprovalSummary, allow: boolean) {
    const loaded = loadedMaterials[item.id];
    if (allow && !canApproveMaterial(item, loaded, bindingValid, targetOnline, nowMs)) {
      toast('审批材料未完整核验或已失效，已禁用批准');
      return;
    }
    if (decidingId || !targetOnline) return;
    setDecidingId(item.id);
    setUnknownOp(null);
    try {
      await remote.mutate(binding.target, 'approval.decide', {
        id: item.id,
        action_digest: loaded?.action_digest ?? item.action_digest,
        allow,
      });
      toast(allow ? '已批准该操作' : '已拒绝该操作');
      setRefreshTick((n) => n + 1);
    } catch (error) {
      if (error instanceof UnknownOperation) {
        const hint = formatUnknownOperationHint(error);
        setUnknownOp({ id: error.operation_id, text: hint });
        toast(hint);
      } else {
        toast(message(error));
      }
      setRefreshTick((n) => n + 1);
    } finally {
      setDecidingId(null);
    }
  }

  async function stopChild(childId: string) {
    if (!targetOnline || stoppingIds.has(childId)) return;
    setStoppingIds((prev) => new Set(prev).add(childId));
    setUnknownOp(null);
    try {
      await remote.mutate(binding.target, 'job.stop', {
        binding_id: binding.binding_id,
        id: childId,
      });
      toast('已请求停止目标子任务');
      setRefreshTick((n) => n + 1);
    } catch (error) {
      if (error instanceof UnknownOperation) {
        const hint = formatUnknownOperationHint(error);
        setUnknownOp({ id: error.operation_id, text: hint });
        toast(hint);
      } else {
        toast(message(error));
      }
    } finally {
      setStoppingIds((prev) => {
        const next = new Set(prev);
        next.delete(childId);
        return next;
      });
    }
  }

  const handleChildUpdated = useCallback((latest: Job) => {
    setChildJobs((prev) => {
      let changed = false;
      const next = prev.map((item) => {
        if (item.id !== latest.id) return item;
        if (item.version === latest.version) return item;
        changed = true;
        return latest;
      });
      return changed ? next : prev;
    });
  }, []);

  const handleChildCreated = useCallback((created: Job, origin?: ChildCreationOrigin) => {
    if (origin?.bindingId && activeBindingIdRef.current !== origin.bindingId) return false;
    setChildJobs((prev) => mergeChildJobs(prev, [created]));
    setSelectedChildId((curr) =>
      resolveSelectedChildOnCreate(curr, origin?.selectedChildId, created.id),
    );
    setRefreshTick((n) => n + 1);
    return true;
  }, []);

  const handleBackToJobs = useCallback(() => setSelectedChildId(null), []);
  const handleUnknownOp = useCallback((op: { id: string; text: string } | null, bindingId?: string) => {
    if (bindingId && activeBindingIdRef.current !== bindingId) return false;
    setUnknownOp(op);
    return true;
  }, []);

  async function startReviewJob() {
    if (!targetOnline || !bindingValid || startingReview) return;
    const text = reviewPrompt.trim();
    if (!text) return toast('请输入 Review 要求');
    const requestBindingId = binding.binding_id;
    const originSelectedId = selectedChildId;
    setStartingReview(true);
    setUnknownOp(null);
    try {
      const created = await remote.mutate<Job>(binding.target, 'agent.start', {
        binding_id: requestBindingId,
        parent_job: job.id,
        review: true,
        agent: 'codex',
        prompt: text,
        ...(reviewModel ? { model: reviewModel } : {}),
        ...(reviewEffort ? { effort: reviewEffort } : {}),
      });
      if (activeBindingIdRef.current !== requestBindingId) return;
      toast('已发起只读 Codex Review');
      setReviewOpen(false);
      handleChildCreated(created, {
        bindingId: requestBindingId,
        selectedChildId: originSelectedId,
      });
    } catch (error) {
      if (activeBindingIdRef.current !== requestBindingId) return;
      if (error instanceof UnknownOperation) {
        const hint = formatUnknownOperationHint(error);
        setUnknownOp({ id: error.operation_id, text: hint });
        toast(hint);
      } else {
        toast(message(error));
      }
    } finally {
      setStartingReview(false);
    }
  }

  // Git workspace status fetch
  const loadGitStatus = useCallback(
    async (cursor?: number) => {
      if (!targetOnline) return;
      const reqBindingId = binding.binding_id;
      const reqScope = workspaceQueryKey;
      const seq = ++gitReqRef.current.status;
      setGitStatusLoading(true);
      setGitStatusErrorState(null);
      if (cursor === undefined) {
        setGitStatusResult(null);
        invalidateWorkspaceGitDiff(true);
      }
      try {
        const page = await remote.peer<GitPage>(binding.target, 'remote.git', {
          binding_id: reqBindingId,
          mode: 'status',
          ...(cursor !== undefined ? { cursor } : {}),
        });
        if (gitReqRef.current.status !== seq || activeWorkspaceKeyRef.current !== reqScope) return;
        if (!page || typeof page.text !== 'string') {
          setGitStatusErrorState({ scope: reqScope, message: '工作区 Git 状态返回格式无效' });
          if (cursor === undefined) setGitStatusResult(null);
          return;
        }
        setGitStatusResult((prev) =>
          cursor !== undefined && prev && prev.scope === reqScope
            ? {
                scope: reqScope,
                text: prev.text + page.text,
                nextCursor: page.next_cursor,
                limitation: page.limitation || prev.limitation,
              }
            : {
                scope: reqScope,
                text: page.text,
                nextCursor: page.next_cursor,
                limitation: page.limitation,
              },
        );
      } catch (error) {
        if (gitReqRef.current.status !== seq || activeWorkspaceKeyRef.current !== reqScope) return;
        setGitStatusErrorState({ scope: reqScope, message: message(error) });
        if (cursor === undefined) setGitStatusResult(null);
      } finally {
        if (gitReqRef.current.status === seq && activeWorkspaceKeyRef.current === reqScope) {
          setGitStatusLoading(false);
        }
      }
    },
    [
      targetOnline,
      remote,
      binding.target,
      binding.binding_id,
      workspaceQueryKey,
      invalidateWorkspaceGitDiff,
    ],
  );

  useEffect(() => {
    if (activeTab !== 'git' || gitSection !== 'workspace' || !targetOnline) return;
    void loadGitStatus();
    const reqs = gitReqRef.current;
    return () => {
      reqs.status++;
      reqs.diff++;
      setGitStatusLoading(false);
      setGitDiff((prev) => (prev.loading ? { ...prev, loading: false } : prev));
    };
  }, [activeTab, gitSection, targetOnline, loadGitStatus, refreshTick]);

  async function loadGitFileDiff(path: string, staged: boolean, cursor?: number) {
    if (!targetOnline) return;
    const reqBindingId = binding.binding_id;
    const reqScope = workspaceQueryKey;
    const reqSnapshot = gitStatusSnapshotRef.current;
    if (
      cursor !== undefined &&
      (gitDiff.scope !== reqScope ||
        gitDiff.snapshot !== reqSnapshot ||
        gitDiff.file?.path !== path ||
        gitDiff.file?.staged !== staged)
    ) {
      return;
    }
    const seq = ++gitReqRef.current.diff;
    setGitDiff((prev) =>
      cursor !== undefined &&
      prev.scope === reqScope &&
      prev.snapshot === reqSnapshot &&
      prev.file?.path === path &&
      prev.file?.staged === staged
        ? { ...prev, loading: true, error: '' }
        : {
            scope: reqScope,
            snapshot: reqSnapshot,
            file: { path, staged },
            text: '',
            cursor: undefined,
            loading: true,
            error: '',
          },
    );
    try {
      const page = await remote.peer<GitPage>(binding.target, 'remote.git', {
        binding_id: reqBindingId,
        mode: 'diff',
        path,
        staged,
        ...(cursor !== undefined ? { cursor } : {}),
      });
      if (
        gitReqRef.current.diff !== seq ||
        activeWorkspaceKeyRef.current !== reqScope ||
        gitStatusSnapshotRef.current !== reqSnapshot
      ) {
        return;
      }
      if (!page || typeof page.text !== 'string') {
        setGitDiff((prev) =>
          prev.scope === reqScope && prev.snapshot === reqSnapshot
            ? { ...prev, loading: false, error: '文件 Diff 返回格式无效' }
            : prev,
        );
        return;
      }
      setGitDiff((prev) =>
        applyWorkspaceGitDiffPage(
          prev,
          { scope: reqScope, snapshot: reqSnapshot, path, staged, cursor },
          page,
        ),
      );
    } catch (error) {
      if (
        gitReqRef.current.diff !== seq ||
        activeWorkspaceKeyRef.current !== reqScope ||
        gitStatusSnapshotRef.current !== reqSnapshot
      ) {
        return;
      }
      setGitDiff((prev) =>
        prev.scope === reqScope && prev.snapshot === reqSnapshot
          ? { ...prev, loading: false, error: message(error) }
          : prev,
      );
    } finally {
      if (
        gitReqRef.current.diff === seq &&
        activeWorkspaceKeyRef.current === reqScope &&
        gitStatusSnapshotRef.current === reqSnapshot
      ) {
        setGitDiff((prev) => (prev.loading ? { ...prev, loading: false } : prev));
      }
    }
  }

  // Finished child jobs for committed diff
  const finishedChildren = useMemo(
    () =>
      childJobs
        .filter((item) => !live(item))
        .sort((a, b) => (b.ended ?? b.started) - (a.ended ?? a.started)),
    [childJobs],
  );
  const activeCommittedJobId =
    committedJobId && finishedChildren.some((c) => c.id === committedJobId)
      ? committedJobId
      : (finishedChildren[0]?.id ?? '');

  useEffect(() => {
    activeCommittedJobIdRef.current = activeCommittedJobId;
  }, [activeCommittedJobId]);

  const loadCommittedDiff = useCallback(
    async (jobId: string, cursor?: number) => {
      if (!targetOnline || !jobId) return;
      const reqBindingId = binding.binding_id;
      const reqScope = workspaceQueryKey;
      const seq = ++gitReqRef.current.committed;
      setCommittedLoading(true);
      setCommittedErrorState(null);
      if (cursor === undefined) {
        setCommittedResult(null);
        gitReqRef.current.committedFile++;
        setCommittedFileLoading(false);
        setCommittedFileJobId('');
        setCommittedFilePath('');
        setCommittedFileDiff('');
        setCommittedFileCursor(undefined);
        setCommittedFileError('');
      }
      try {
        const page = await remote.peer<GitPage>(binding.target, 'remote.git', {
          binding_id: reqBindingId,
          mode: 'committed',
          job_id: jobId,
          ...(cursor !== undefined ? { cursor } : {}),
        });
        if (
          gitReqRef.current.committed !== seq ||
          activeWorkspaceKeyRef.current !== reqScope ||
          activeCommittedJobIdRef.current !== jobId
        ) {
          return;
        }
        if (!page || typeof page.text !== 'string') {
          setCommittedErrorState({ scope: reqScope, jobId, message: '提交差异返回格式无效' });
          if (cursor === undefined) setCommittedResult(null);
          return;
        }
        setCommittedResult((prev) =>
          cursor !== undefined && prev && prev.scope === reqScope && prev.jobId === jobId
            ? {
                scope: reqScope,
                jobId,
                page: {
                  ...page,
                  before: page.before ?? prev.page.before,
                  after: page.after ?? prev.page.after,
                  limitation: page.limitation || prev.page.limitation,
                  text: prev.page.text + page.text,
                },
              }
            : { scope: reqScope, jobId, page },
        );
      } catch (error) {
        if (
          gitReqRef.current.committed !== seq ||
          activeWorkspaceKeyRef.current !== reqScope ||
          activeCommittedJobIdRef.current !== jobId
        ) {
          return;
        }
        setCommittedErrorState({ scope: reqScope, jobId, message: message(error) });
        if (cursor === undefined) setCommittedResult(null);
      } finally {
        if (
          gitReqRef.current.committed === seq &&
          activeWorkspaceKeyRef.current === reqScope &&
          activeCommittedJobIdRef.current === jobId
        ) {
          setCommittedLoading(false);
        }
      }
    },
    [targetOnline, remote, binding.target, binding.binding_id, workspaceQueryKey],
  );

  useEffect(() => {
    if (activeTab !== 'git' || gitSection !== 'committed' || !targetOnline || !activeCommittedJobId) {
      return;
    }
    void loadCommittedDiff(activeCommittedJobId);
    const reqs = gitReqRef.current;
    return () => {
      reqs.committed++;
      reqs.committedFile++;
      setCommittedLoading(false);
      setCommittedFileLoading(false);
    };
  }, [activeTab, gitSection, targetOnline, activeCommittedJobId, loadCommittedDiff, refreshTick]);

  async function loadCommittedFileDiff(jobId: string, path: string, cursor?: number) {
    if (!targetOnline || !jobId || !path) return;
    const reqBindingId = binding.binding_id;
    const reqScope = workspaceQueryKey;
    const seq = ++gitReqRef.current.committedFile;
    setCommittedFileJobId(jobId);
    setCommittedFilePath(path);
    setCommittedFileLoading(true);
    setCommittedFileError('');
    if (cursor === undefined) {
      setCommittedFileDiff('');
      setCommittedFileCursor(undefined);
    }
    try {
      const page = await remote.peer<GitPage>(binding.target, 'remote.git', {
        binding_id: reqBindingId,
        mode: 'committed',
        job_id: jobId,
        path,
        ...(cursor !== undefined ? { cursor } : {}),
      });
      if (
        gitReqRef.current.committedFile !== seq ||
        activeWorkspaceKeyRef.current !== reqScope ||
        activeCommittedJobIdRef.current !== jobId
      ) {
        return;
      }
      setCommittedFileDiff((prev) =>
        cursor !== undefined ? prev + (page.text ?? '') : (page.text ?? ''),
      );
      setCommittedFileCursor(page.next_cursor);
    } catch (error) {
      if (
        gitReqRef.current.committedFile !== seq ||
        activeWorkspaceKeyRef.current !== reqScope ||
        activeCommittedJobIdRef.current !== jobId
      ) {
        return;
      }
      const errMsg = message(error);
      setCommittedFileError(errMsg);
      toast(errMsg);
    } finally {
      if (
        gitReqRef.current.committedFile === seq &&
        activeWorkspaceKeyRef.current === reqScope &&
        activeCommittedJobIdRef.current === jobId
      ) {
        setCommittedFileLoading(false);
      }
    }
  }

  const currentGitStatus =
    gitStatusResult && gitStatusResult.scope === workspaceQueryKey ? gitStatusResult : null;
  const currentGitStatusError =
    gitStatusErrorState && gitStatusErrorState.scope === workspaceQueryKey
      ? gitStatusErrorState.message
      : '';
  const selectedGitFile = gitDiff.scope === workspaceQueryKey ? gitDiff.file : null;
  const gitDiffText = gitDiff.scope === workspaceQueryKey ? gitDiff.text : '';
  const gitDiffCursor = gitDiff.scope === workspaceQueryKey ? gitDiff.cursor : undefined;
  const gitDiffLoading = gitDiff.scope === workspaceQueryKey && gitDiff.loading;
  const gitDiffError = gitDiff.scope === workspaceQueryKey ? gitDiff.error : '';
  const parsedStatus = useMemo(
    () => parseGitStatusPorcelain(currentGitStatus?.text ?? ''),
    [currentGitStatus?.text],
  );
  const workspaceEntryCount =
    parsedStatus.staged.length + parsedStatus.unstaged.length + parsedStatus.untracked.length;
  const workspaceGitView = resolveWorkspaceGitStatus({
    targetOnline,
    workspaceScope: workspaceQueryKey,
    loading: gitStatusLoading,
    error: currentGitStatusError,
    result: gitStatusResult,
    entryCount: workspaceEntryCount,
  });
  const currentCommittedPage = selectCommittedGitPage(
    committedResult,
    workspaceQueryKey,
    activeCommittedJobId,
  );
  const currentCommittedError =
    committedErrorState &&
    committedErrorState.scope === workspaceQueryKey &&
    committedErrorState.jobId === activeCommittedJobId
      ? committedErrorState.message
      : '';
  const committedLimitation =
    currentCommittedPage?.limitation ||
    currentCommittedPage?.before?.error ||
    currentCommittedPage?.after?.error ||
    '';
  const committedEmpty =
    currentCommittedPage && !currentCommittedPage.text.trim()
      ? resolveCommittedDiffEmpty(currentCommittedPage)
      : null;
  const committedPaths = useMemo(
    () => (currentCommittedPage?.text ? parseCommittedStatPaths(currentCommittedPage.text) : []),
    [currentCommittedPage?.text],
  );
  const currentCommittedFilePath = committedFileJobId === activeCommittedJobId ? committedFilePath : '';
  const currentCommittedFileDiff = committedFileJobId === activeCommittedJobId ? committedFileDiff : '';
  const currentCommittedFileCursor =
    committedFileJobId === activeCommittedJobId ? committedFileCursor : undefined;
  const currentCommittedFileError =
    committedFileJobId === activeCommittedJobId ? committedFileError : '';

  const selectedChild = useMemo(
    () => childJobs.find((item) => item.id === selectedChildId),
    [childJobs, selectedChildId],
  );

  const currentTurnChildren = useMemo(
    () => childJobs.filter((c) => c.parent_orchestrator?.job_id === job.id),
    [childJobs, job.id],
  );
  const earlierChildren = useMemo(
    () => childJobs.filter((c) => c.parent_orchestrator?.job_id !== job.id),
    [childJobs, job.id],
  );

  return (
    <aside
      id="controlPanel"
      data-binding-id={binding.binding_id}
      aria-label="跨设备联动控制面板"
      className="flex h-full min-h-0 flex-col bg-sidebar/35 text-foreground"
    >
      {/* Panel Header */}
      <div className="shrink-0 space-y-2 border-b border-border/75 bg-background/90 px-3.5 py-2.5">
        <div className="flex items-center justify-between gap-2">
          <div className="flex min-w-0 items-center gap-2">
            <span
              aria-hidden="true"
              className={cn(
                'size-2 shrink-0 rounded-full',
                targetOnline ? 'bg-emerald-600' : 'bg-muted-foreground/50',
              )}
            />
            <h2 className="truncate text-[13px] font-semibold text-foreground">
              {targetLabel} · 联动面板
            </h2>
          </div>
          <div className="flex shrink-0 items-center gap-1">
            <Button
              type="button"
              variant="ghost"
              size="icon-xs"
              aria-label="刷新联动面板"
              onClick={() => {
                setRefreshTick((n) => n + 1);
                onRetryVerify();
              }}
            >
              <RefreshCw className="size-3.5" />
            </Button>
            {effectiveStatus !== 'revoked' && (
              <Button
                type="button"
                variant="ghost"
                size="xs"
                disabled={revoking}
                className="h-7 gap-1 px-2 text-xs text-destructive hover:bg-destructive/10 hover:text-destructive"
                onClick={() => setRevokeDialogOpen(true)}
              >
                <Unlink2 className="size-3" aria-hidden="true" />
                <span>{effectiveStatus === 'revoke_unconfirmed' ? '重试解除' : '解除绑定'}</span>
              </Button>
            )}
            {onClose && (
              <Button
                type="button"
                variant="ghost"
                size="icon-xs"
                aria-label="收起联动面板"
                onClick={onClose}
              >
                <X className="size-4" />
              </Button>
            )}
          </div>
        </div>

        <div className="flex flex-wrap items-center gap-1.5 text-[11px]">
          <span
            title={binding.workspace}
            className="inline-flex min-w-0 max-w-full items-center gap-1 rounded-full border border-border/80 bg-muted/50 px-2 py-0.5 font-mono text-foreground"
          >
            <Folder className="size-3 shrink-0 text-muted-foreground" aria-hidden="true" />
            <span className="truncate">{basenameOf(binding.workspace) || binding.workspace}</span>
          </span>
          <Badge
            variant={isYolo ? 'destructive' : 'secondary'}
            className={cn('h-5 rounded-full px-2 text-[10px]', isYolo && 'bg-destructive text-white')}
          >
            {bindingModeLabel(binding)}
            {isYolo && binding.system_user ? ` · ${binding.system_user}` : ''}
          </Badge>
          <Badge
            variant="outline"
            className={cn(
              'h-5 rounded-full px-2 text-[10px]',
              effectiveStatus === 'valid' && 'bg-secondary text-secondary-foreground',
              (effectiveStatus === 'invalid' || effectiveStatus === 'revoked') &&
                'border-destructive/30 bg-destructive/10 text-destructive',
              (effectiveStatus === 'offline' || effectiveStatus === 'revoke_unconfirmed') &&
                'border-amber-600/35 bg-amber-500/15 text-amber-900',
            )}
          >
            {bindingStatusLabel(effectiveStatus)}
          </Badge>
          {sharedOwner && (
            <span className="inline-flex items-center gap-1 text-[10px] text-muted-foreground">
              <UserRound className="size-3" aria-hidden="true" />
              {sharedOwner} · 共同管理
            </span>
          )}
        </div>

        {unknownOp && (
          <div
            role="alert"
            data-panel-unknown-op={unknownOp.id}
            className="flex items-start justify-between gap-2 rounded-xl border border-amber-600/35 bg-amber-50 px-2.5 py-1.5 text-[11px] text-amber-950"
          >
            <span className="min-w-0 wrap-anywhere">{unknownOp.text}</span>
            <button
              type="button"
              aria-label="关闭未知操作提示"
              onClick={() => setUnknownOp(null)}
              className="shrink-0 text-amber-800 hover:text-amber-950"
            >
              <X className="size-3.5" />
            </button>
          </div>
        )}
      </div>

      {/* Tabs */}
      <Tabs
        value={activeTab}
        onValueChange={(v) => onTabChange(v as ControlPanelTab)}
        className="flex min-h-0 flex-1 flex-col gap-0"
      >
        <TabsList
          variant="line"
          aria-label="联动面板视图"
          className="grid w-full shrink-0 grid-cols-4 border-b border-border/75 bg-background/60 px-2"
        >
          <TabsTrigger value="jobs" data-panel-tab="jobs" className="gap-1 px-1.5 text-xs">
            <span>子任务</span>
            {childJobs.length > 0 && (
              <span className="rounded-full bg-secondary px-1.5 text-[10px] text-accent-foreground tabular-nums">
                {childJobs.length}
                {jobsMore ? '+' : ''}
              </span>
            )}
          </TabsTrigger>
          <TabsTrigger value="approvals" data-panel-tab="approvals" className="gap-1 px-1.5 text-xs">
            <span>审批</span>
            {pendingApprovalsCount > 0 ? (
              <span className="rounded-full bg-amber-600 px-1.5 text-[10px] font-semibold text-white tabular-nums">
                {pendingApprovalsCount}
              </span>
            ) : (
              reviewingApprovalsCount > 0 && (
                <span className="rounded-full bg-primary/15 px-1.5 text-[10px] text-primary tabular-nums">
                  {reviewingApprovalsCount}
                </span>
              )
            )}
          </TabsTrigger>
          <TabsTrigger value="activity" data-panel-tab="activity" className="gap-1 px-1.5 text-xs">
            <span>动态</span>
            {timeline.length > 0 && (
              <span className="rounded-full bg-muted px-1.5 text-[10px] text-muted-foreground tabular-nums">
                {timeline.length}
              </span>
            )}
          </TabsTrigger>
          <TabsTrigger value="git" data-panel-tab="git" className="gap-1 px-1.5 text-xs">
            <span>Git</span>
          </TabsTrigger>
        </TabsList>

        {/* Tab 1: Child Jobs & Logs */}
        <TabsContent value="jobs" className="flex min-h-0 flex-1 flex-col overflow-hidden">
          {selectedChild ? (
            <ChildJobDetail
              binding={binding}
              parentJobId={job.id}
              child={selectedChild}
              remote={remote}
              targetOnline={targetOnline}
              bindingValid={bindingValid}
              codexAvailable={Boolean(codexEntry)}
              sessionRunning={childJobs.some(
                (c) =>
                  live(c) &&
                  (c.session_root ?? c.id) === (selectedChild.session_root ?? selectedChild.id),
              )}
              stopping={stoppingIds.has(selectedChild.id)}
              onBack={handleBackToJobs}
              onStop={() => void stopChild(selectedChild.id)}
              onUpdated={handleChildUpdated}
              onCreated={handleChildCreated}
              onUnknownOp={handleUnknownOp}
              onOpenApprovals={() => onTabChange('approvals')}
              toast={toast}
            />
          ) : (
            <ScrollArea className="min-h-0 flex-1 [&_[data-slot=scroll-area-viewport]>div]:!block">
              <div className="space-y-3 p-3">
                <div className="flex items-center justify-between gap-2">
                  <span className="text-xs font-medium text-muted-foreground">
                    目标机子任务（{runningChildrenCount} 运行中）
                  </span>
                  <Button
                    type="button"
                    id="triggerReviewButton"
                    size="xs"
                    variant="outline"
                    disabled={!targetOnline || !bindingValid || !codexEntry}
                    title={
                      !codexEntry
                        ? '目标设备未安装 Codex'
                        : !bindingValid
                          ? '当前绑定不可发起新任务'
                          : '发起独立只读 Codex Review'
                    }
                    className="h-7 gap-1 rounded-lg bg-background px-2 text-xs"
                    onClick={() => setReviewOpen((v) => !v)}
                  >
                    <Sparkles className="size-3.5 text-accent-foreground" aria-hidden="true" />
                    一键 Review
                  </Button>
                </div>

                {reviewOpen && (
                  <div
                    id="reviewLaunchForm"
                    className="space-y-2 rounded-2xl border border-accent-foreground/25 bg-background p-3 text-xs shadow-2xs"
                  >
                    <div className="flex items-center justify-between gap-2">
                      <span className="flex items-center gap-1.5 font-semibold text-foreground">
                        <ShieldCheck className="size-3.5 text-accent-foreground" aria-hidden="true" />
                        Codex 只读 Review
                      </span>
                      <Badge variant="secondary" className="h-5 rounded-full text-[10px]">
                        始终只读
                      </Badge>
                    </div>
                    <p className="text-[11px] text-muted-foreground">
                      即使当前绑定为 YOLO，一键 Review 仍创建独立只读任务，不修改目标机文件。
                    </p>
                    <Textarea
                      id="reviewPromptInput"
                      rows={3}
                      aria-label="Review 指令"
                      value={reviewPrompt}
                      onChange={(e) => setReviewPrompt(e.target.value)}
                      className="min-h-16 text-xs"
                    />
                    {codexEntry && codexEntry.models.length > 0 && (
                      <div className="grid grid-cols-2 gap-1.5">
                        <select
                          aria-label="Review 模型"
                          value={reviewModel}
                          onChange={(e) => {
                            const nextModel = e.target.value;
                            setReviewModel(nextModel);
                            const nextEfforts =
                              codexEntry.model_efforts?.[nextModel] ?? codexEntry.efforts ?? [];
                            if (nextEfforts.length && !nextEfforts.includes(reviewEffort)) {
                              setReviewEffort(nextEfforts[0] ?? '');
                            } else if (!nextEfforts.length && reviewEffort) {
                              setReviewEffort('');
                            }
                          }}
                          className="h-8 rounded-lg border border-input bg-background px-2 text-xs"
                        >
                          {codexEntry.models.map((m) => (
                            <option key={m} value={m}>
                              {codexEntry.model_names?.[m] || m}
                            </option>
                          ))}
                        </select>
                        <select
                          aria-label="Review 思考强度"
                          value={reviewEffort}
                          onChange={(e) => setReviewEffort(e.target.value)}
                          className="h-8 rounded-lg border border-input bg-background px-2 text-xs"
                        >
                          {(codexEntry.model_efforts?.[reviewModel] ?? codexEntry.efforts ?? []).map(
                            (lvl) => (
                              <option key={lvl} value={lvl}>
                                {lvl}
                              </option>
                            ),
                          )}
                        </select>
                      </div>
                    )}
                    <div className="flex justify-end gap-1.5">
                      <Button
                        type="button"
                        variant="ghost"
                        size="xs"
                        onClick={() => setReviewOpen(false)}
                      >
                        取消
                      </Button>
                      <Button
                        type="button"
                        id="submitReviewButton"
                        size="xs"
                        disabled={startingReview || !reviewPrompt.trim()}
                        onClick={() => void startReviewJob()}
                      >
                        {startingReview ? (
                          <LoaderCircle className="size-3 motion-safe:animate-spin" />
                        ) : (
                          <Play className="size-3" />
                        )}
                        开始只读审查
                      </Button>
                    </div>
                  </div>
                )}

                {jobsError && (
                  <p
                    role="alert"
                    className="rounded-xl border border-destructive/25 bg-destructive/8 p-2.5 text-xs text-destructive"
                  >
                    获取子任务失败：{jobsError}
                  </p>
                )}

                {!targetOnline && (
                  <p className="rounded-xl border border-amber-600/25 bg-amber-50 p-2.5 text-xs text-amber-900">
                    目标设备离线，恢复在线后将自动同步子任务列表与日志。
                  </p>
                )}

                {childJobs.length === 0 && targetOnline && !jobsError && (
                  <p className="py-8 text-center text-xs text-muted-foreground">
                    此绑定下还没有目标机子任务。
                  </p>
                )}

                {currentTurnChildren.length > 0 && (
                  <div className="space-y-1.5">
                    <div className="text-[11px] font-medium text-muted-foreground">当前轮次子任务</div>
                    {currentTurnChildren.map((child) => (
                      <ChildJobRow
                        key={child.id}
                        child={child}
                        stopping={stoppingIds.has(child.id)}
                        targetOnline={targetOnline}
                        onSelect={() => setSelectedChildId(child.id)}
                        onStop={() => void stopChild(child.id)}
                      />
                    ))}
                  </div>
                )}

                {earlierChildren.length > 0 && (
                  <div className="space-y-1.5">
                    <div className="text-[11px] font-medium text-muted-foreground">
                      {currentTurnChildren.length > 0 ? '本绑定更早轮次' : '本绑定子任务'}
                    </div>
                    {earlierChildren.map((child) => (
                      <ChildJobRow
                        key={child.id}
                        child={child}
                        stopping={stoppingIds.has(child.id)}
                        targetOnline={targetOnline}
                        onSelect={() => setSelectedChildId(child.id)}
                        onStop={() => void stopChild(child.id)}
                      />
                    ))}
                  </div>
                )}

                {jobsMore && jobsCursor && (
                  <Button
                    type="button"
                    id="loadMoreChildJobs"
                    variant="outline"
                    size="sm"
                    disabled={jobsLoadingMore || !targetOnline}
                    className="h-8 w-full rounded-xl text-xs"
                    onClick={() => void loadMoreChildJobs()}
                  >
                    {jobsLoadingMore && <LoaderCircle className="size-3.5 motion-safe:animate-spin" />}
                    加载更多子任务
                  </Button>
                )}
              </div>
            </ScrollArea>
          )}
        </TabsContent>

        {/* Tab 2: Approval Queue */}
        <TabsContent value="approvals" className="flex min-h-0 flex-1 flex-col overflow-hidden">
          <ScrollArea className="min-h-0 flex-1 [&_[data-slot=scroll-area-viewport]>div]:!block">
            <div className="space-y-3 p-3">
              {approvalsError && (
                <p
                  role="alert"
                  className="rounded-xl border border-destructive/25 bg-destructive/8 p-2.5 text-xs text-destructive"
                >
                  获取审批队列失败：{approvalsError}
                </p>
              )}

              {!targetOnline && (
                <p className="rounded-xl border border-amber-600/25 bg-amber-50 p-2.5 text-xs text-amber-900">
                  目标设备离线，重新连接后可加载完整审批材料并确认。
                </p>
              )}

              {approvals.length === 0 && targetOnline && !approvalsError && (
                <div className="py-8 text-center text-xs text-muted-foreground">
                  <p>当前没有待审批或代审中的操作</p>
                  <p className="mt-1 text-[11px]">所有已登录可信 Web 账号均可共同处理绑定审批。</p>
                </div>
              )}

              {approvals.length > 0 && (
                <div className="space-y-1.5" role="list" aria-label="待审批操作队列">
                  {approvals.map((item) => {
                    const selected = activeApproval?.id === item.id;
                    const remaining = formatExpiryRemaining(item.expires_at, nowMs);
                    const isReviewing = item.state === 'reviewing';
                    return (
                      <button
                        key={item.id}
                        type="button"
                        data-approval-item={item.id}
                        aria-current={selected ? 'true' : undefined}
                        onClick={() => setSelectedApprovalId(item.id)}
                        className={cn(
                          'flex w-full min-w-0 flex-col items-start gap-1 rounded-xl border p-2.5 text-left transition-colors',
                          selected
                            ? 'border-amber-600/45 bg-amber-50/85 shadow-2xs'
                            : 'border-border/80 bg-background hover:bg-muted/50',
                        )}
                      >
                        <div className="flex w-full min-w-0 items-center justify-between gap-2">
                          <span className="truncate text-xs font-semibold text-foreground">
                            {actionLabel(item.action)}
                          </span>
                          <Badge
                            variant="outline"
                            className={cn(
                              'h-5 shrink-0 gap-1 rounded-full px-2 text-[10px]',
                              isReviewing
                                ? 'border-primary/30 bg-primary/10 text-primary'
                                : 'border-amber-600/35 bg-amber-500/15 text-amber-900',
                            )}
                          >
                            {isReviewing && (
                              <LoaderCircle className="size-2.5 motion-safe:animate-spin" />
                            )}
                            {isReviewing ? 'Go 代审中' : '待你确认'}
                          </Badge>
                        </div>
                        <div className="flex w-full flex-wrap items-center gap-2 text-[11px] text-muted-foreground">
                          <code className="font-mono">{item.action}</code>
                          <span>{item.job_id ? `任务 ${item.job_id.slice(0, 7)}` : '独立文件操作'}</span>
                          <span className="ml-auto tabular-nums">{remaining}</span>
                        </div>
                      </button>
                    );
                  })}
                </div>
              )}

              {activeApproval && (
                <ApprovalMaterialCard
                  item={activeApproval}
                  loaded={loadedMaterials[activeApproval.id]}
                  loading={loadingApprovalId === activeApproval.id}
                  deciding={decidingId === activeApproval.id}
                  bindingValid={bindingValid}
                  targetOnline={targetOnline}
                  nowMs={nowMs}
                  onReload={() => void fetchApprovalDetail(activeApproval)}
                  onDecide={(allow) => void decideApproval(activeApproval, allow)}
                  onJumpJob={(jid) => {
                    setSelectedChildId(jid);
                    onTabChange('jobs');
                  }}
                />
              )}
            </div>
          </ScrollArea>
        </TabsContent>

        {/* Tab 3: Tool Activity Timeline */}
        <TabsContent value="activity" className="flex min-h-0 flex-1 flex-col overflow-hidden">
          <ScrollArea className="min-h-0 flex-1 [&_[data-slot=scroll-area-viewport]>div]:!block">
            <div className="space-y-2.5 p-3">
              <div className="flex items-center justify-between gap-2 text-xs text-muted-foreground">
                <span className="flex items-center gap-1.5 font-medium">
                  <Activity className="size-3.5 text-accent-foreground" aria-hidden="true" />
                  工具调用时间线
                </span>
                <span className="text-[11px] tabular-nums">共 {timeline.length} 条</span>
              </div>
              <p className="text-[11px] text-muted-foreground">
                「工具已返回」仅表示收到调用回执，最终结果以子任务与审批状态为准。
              </p>

              {activityError && (
                <p
                  role="alert"
                  className="rounded-xl border border-destructive/25 bg-destructive/8 p-2 text-xs text-destructive"
                >
                  读取活动时间线失败：{activityError}
                </p>
              )}

              {!timeline.length && !activityError && (
                <p className="py-8 text-center text-xs text-muted-foreground">
                  暂无工具调用活动记录。仅展示工具名、状态与时间，不包含敏感参数或令牌。
                </p>
              )}

              <ol className="space-y-1.5" aria-label="工具调用记录">
                {timeline.map((item) => {
                  const friendly = remoteToolLabel(item.tool);
                  return (
                    <li
                      key={item.tool_use_id}
                      data-activity-id={item.tool_use_id}
                      data-activity-state={item.state}
                      className="flex min-w-0 items-center gap-2 rounded-xl border border-border/80 bg-background px-2.5 py-2 text-xs"
                    >
                      {item.state === 'running' ? (
                        <LoaderCircle className="size-3.5 shrink-0 text-primary motion-safe:animate-spin" />
                      ) : item.state === 'done' ? (
                        <CheckCircle2 className="size-3.5 shrink-0 text-emerald-600" />
                      ) : item.state === 'failed' ? (
                        <XCircle className="size-3.5 shrink-0 text-destructive" />
                      ) : (
                        <AlertTriangle className="size-3.5 shrink-0 text-amber-700" />
                      )}
                      <div className="min-w-0 flex-1">
                        <div className="flex items-center gap-1.5">
                          <span className="truncate font-mono font-medium text-foreground">
                            {item.tool}
                          </span>
                          {friendly && (
                            <span className="shrink-0 text-[10px] text-muted-foreground">
                              {friendly}
                            </span>
                          )}
                          <Badge
                            variant={item.state === 'failed' ? 'destructive' : 'secondary'}
                            title={
                              item.state === 'done'
                                ? '仅表示工具调用已返回，最终结果以子任务与审批状态为准'
                                : undefined
                            }
                            className={cn(
                              'ml-auto h-4 shrink-0 rounded-full px-1.5 text-[10px]',
                              item.state === 'unknown' && 'bg-amber-500/20 text-amber-900',
                            )}
                          >
                            {activityStateLabel(item.state)}
                          </Badge>
                        </div>
                        <div className="mt-0.5 flex items-center gap-2 text-[10px] text-muted-foreground">
                          <code className="font-mono">{item.tool_use_id.slice(0, 12)}</code>
                          <span className="ml-auto tabular-nums">{formatMessageTime(item.at)}</span>
                        </div>
                      </div>
                    </li>
                  );
                })}
              </ol>

              {activityMore && (
                <Button
                  type="button"
                  id="loadMoreActivity"
                  variant="outline"
                  size="sm"
                  disabled={activityLoadingMore || !orchestratorAvailable}
                  className="h-8 w-full rounded-xl text-xs"
                  onClick={() => void loadMoreActivity()}
                >
                  {activityLoadingMore && <LoaderCircle className="size-3.5 motion-safe:animate-spin" />}
                  加载更多活动
                </Button>
              )}
            </div>
          </ScrollArea>
        </TabsContent>

        {/* Tab 4: Git Diff & Committed Changes */}
        <TabsContent value="git" className="flex min-h-0 flex-1 flex-col overflow-hidden">
          <div className="flex shrink-0 items-center justify-between gap-2 border-b border-border/70 px-3 py-2">
            <div
              role="group"
              aria-label="Git 视图切换"
              className="inline-flex rounded-lg border border-border/80 bg-background p-0.5 text-xs"
            >
              <button
                type="button"
                data-git-mode="workspace"
                aria-pressed={gitSection === 'workspace'}
                onClick={() => setGitSection('workspace')}
                className={cn(
                  'rounded-md px-2.5 py-1 font-medium transition-colors',
                  gitSection === 'workspace'
                    ? 'bg-primary text-primary-foreground'
                    : 'text-muted-foreground hover:text-foreground',
                )}
              >
                工作区变更
              </button>
              <button
                type="button"
                data-git-mode="committed"
                aria-pressed={gitSection === 'committed'}
                onClick={() => setGitSection('committed')}
                className={cn(
                  'rounded-md px-2.5 py-1 font-medium transition-colors',
                  gitSection === 'committed'
                    ? 'bg-primary text-primary-foreground'
                    : 'text-muted-foreground hover:text-foreground',
                )}
              >
                提交差异
              </button>
            </div>
            <Button
              type="button"
              variant="ghost"
              size="icon-xs"
              aria-label="刷新 Git 状态"
              disabled={!targetOnline || gitStatusLoading || committedLoading}
              onClick={() => {
                if (gitSection === 'workspace') void loadGitStatus();
                else if (activeCommittedJobId) void loadCommittedDiff(activeCommittedJobId);
              }}
            >
              <RefreshCw
                className={cn(
                  'size-3.5',
                  (gitStatusLoading || committedLoading) && 'motion-safe:animate-spin',
                )}
              />
            </Button>
          </div>

          <ScrollArea className="min-h-0 flex-1 [&_[data-slot=scroll-area-viewport]>div]:!block">
            {gitSection === 'workspace' ? (
              <div className="space-y-3 p-3 text-xs">
                {workspaceGitView.kind === 'offline' && (
                  <p
                    data-git-status-state="offline"
                    className="rounded-xl border border-amber-600/25 bg-amber-50 p-2.5 text-amber-900"
                  >
                    {workspaceGitView.notice}
                  </p>
                )}

                {targetOnline && currentGitStatusError && (
                  <p
                    role="alert"
                    data-git-status-state="error"
                    className="rounded-xl border border-destructive/25 bg-destructive/8 p-2.5 text-destructive"
                  >
                    读取工作区 Git 状态失败：{currentGitStatusError}
                  </p>
                )}

                {targetOnline && currentGitStatus?.limitation && (
                  <div
                    role="status"
                    data-git-limitation="true"
                    data-git-status-state="unavailable"
                    className="flex items-start gap-1.5 rounded-xl border border-amber-600/30 bg-amber-50 p-2 text-[11px] text-amber-900"
                  >
                    <AlertTriangle className="mt-0.5 size-3.5 shrink-0" />
                    <span>限制说明：{formatLimitation(currentGitStatus.limitation)}</span>
                  </div>
                )}

                {workspaceGitView.kind === 'loading' && (
                  <div
                    data-git-status-state="loading"
                    className="flex items-center gap-1.5 py-4 text-muted-foreground"
                  >
                    <LoaderCircle className="size-3.5 motion-safe:animate-spin" />
                    <span>{workspaceGitView.notice}</span>
                  </div>
                )}

                {workspaceGitView.kind === 'not_queried' && (
                  <p
                    data-git-status-state="not_queried"
                    className="py-6 text-center text-muted-foreground"
                  >
                    {workspaceGitView.notice}
                  </p>
                )}

                {workspaceGitView.kind === 'truncated' && (
                  <p
                    data-git-status-state="truncated"
                    className="rounded-xl border border-amber-600/25 bg-amber-50 p-2.5 text-amber-900"
                  >
                    {workspaceGitView.notice}
                  </p>
                )}

                {workspaceGitView.kind === 'unavailable' && !currentGitStatus?.limitation && (
                  <p
                    data-git-status-state="unavailable"
                    className="rounded-xl border border-amber-600/25 bg-amber-50 p-2.5 text-amber-900"
                  >
                    {workspaceGitView.notice}
                  </p>
                )}

                {workspaceGitView.canShowClean && (
                  <p data-git-status-state="clean" className="py-6 text-center text-muted-foreground">
                    {workspaceGitView.notice}
                  </p>
                )}

                {targetOnline && currentGitStatus && (
                  <>
                    <GitStatusGroup
                      title="已暂存"
                      entries={parsedStatus.staged}
                      selected={selectedGitFile?.staged ? selectedGitFile.path : ''}
                      onSelect={(entry) => void loadGitFileDiff(entry.path, true)}
                    />
                    <GitStatusGroup
                      title="未暂存"
                      entries={parsedStatus.unstaged}
                      selected={selectedGitFile && !selectedGitFile.staged ? selectedGitFile.path : ''}
                      onSelect={(entry) => void loadGitFileDiff(entry.path, false)}
                    />
                    <GitStatusGroup title="未跟踪" entries={parsedStatus.untracked} />
                  </>
                )}

                {targetOnline && currentGitStatus?.nextCursor !== undefined && (
                  <Button
                    type="button"
                    variant="outline"
                    size="xs"
                    disabled={gitStatusLoading || !targetOnline}
                    className="w-full rounded-xl"
                    onClick={() => void loadGitStatus(currentGitStatus.nextCursor)}
                  >
                    加载更多文件状态
                  </Button>
                )}

                {targetOnline && selectedGitFile && (
                  <div className="space-y-2 border-t border-border/70 pt-2.5">
                    <div className="flex items-center justify-between gap-2">
                      <span className="flex min-w-0 items-center gap-1.5 font-mono text-[11px] font-medium text-foreground">
                        <FileDiff className="size-3.5 shrink-0 text-accent-foreground" />
                        <span className="truncate">{selectedGitFile.path}</span>
                        <Badge variant="secondary" className="h-4 shrink-0 text-[10px]">
                          {selectedGitFile.staged ? '已暂存' : '未暂存'}
                        </Badge>
                      </span>
                      <Button
                        type="button"
                        variant="ghost"
                        size="icon-xs"
                        aria-label="关闭 Diff 预览"
                        onClick={() => invalidateWorkspaceGitDiff()}
                      >
                        <X className="size-3.5" />
                      </Button>
                    </div>
                    {gitDiffError && <p className="text-destructive">{gitDiffError}</p>}
                    {gitDiffLoading && !gitDiffText ? (
                      <div className="flex items-center gap-1.5 py-4 text-muted-foreground">
                        <LoaderCircle className="size-3.5 motion-safe:animate-spin" />
                        <span>正在加载 Diff…</span>
                      </div>
                    ) : !gitDiffError || gitDiffText ? (
                      <DiffLines text={gitDiffText} />
                    ) : null}
                    {gitDiffCursor !== undefined && (
                      <Button
                        type="button"
                        id="loadMoreGitDiff"
                        variant="outline"
                        size="xs"
                        disabled={gitDiffLoading}
                        className="w-full rounded-xl"
                        onClick={() =>
                          void loadGitFileDiff(
                            selectedGitFile.path,
                            selectedGitFile.staged,
                            gitDiffCursor,
                          )
                        }
                      >
                        {gitDiffLoading && <LoaderCircle className="size-3 motion-safe:animate-spin" />}
                        加载更多 Diff
                      </Button>
                    )}
                  </div>
                )}

                <p className="text-[11px] text-muted-foreground">
                  展示目标工作区当前文件状态，不推断共享目录中的修改作者。
                </p>
              </div>
            ) : (
              <div className="space-y-3 p-3 text-xs">
                {!targetOnline && (
                  <p className="rounded-xl border border-amber-600/25 bg-amber-50 p-2.5 text-amber-900">
                    目标设备离线，恢复在线后可读取子任务提交差异。
                  </p>
                )}

                {finishedChildren.length === 0 ? (
                  targetOnline && (
                    <p className="py-6 text-center text-muted-foreground">
                      暂无已完成的目标子任务提交记录。任务结束后将自动比对前后 HEAD 差异。
                    </p>
                  )
                ) : (
                  <>
                    <div className="space-y-1">
                      <label
                        htmlFor="committedJobSelect"
                        className="text-[11px] font-medium text-muted-foreground"
                      >
                        选择已完成子任务
                      </label>
                      <select
                        id="committedJobSelect"
                        value={activeCommittedJobId}
                        onChange={(e) => {
                          gitReqRef.current.committed++;
                          gitReqRef.current.committedFile++;
                          setCommittedResult(null);
                          setCommittedErrorState(null);
                          setCommittedFileJobId('');
                          setCommittedFilePath('');
                          setCommittedFileDiff('');
                          setCommittedFileCursor(undefined);
                          setCommittedFileLoading(false);
                          setCommittedFileError('');
                          setCommittedJobId(e.target.value);
                        }}
                        className="h-8 w-full rounded-xl border border-input bg-background px-2.5 text-xs"
                      >
                        {finishedChildren.map((child) => (
                          <option key={child.id} value={child.id}>
                            {child.title} ({child.id.slice(0, 7)})
                          </option>
                        ))}
                      </select>
                    </div>

                    {targetOnline && currentCommittedError && (
                      <p
                        role="alert"
                        className="rounded-xl border border-destructive/25 bg-destructive/8 p-2.5 text-destructive"
                      >
                        读取提交差异失败：{currentCommittedError}
                      </p>
                    )}

                    {targetOnline && committedLoading && !currentCommittedPage && (
                      <div className="flex items-center gap-1.5 py-4 text-muted-foreground">
                        <LoaderCircle className="size-3.5 motion-safe:animate-spin" />
                        <span>正在读取任务提交差异…</span>
                      </div>
                    )}

                    {targetOnline &&
                      !committedLoading &&
                      !currentCommittedError &&
                      !currentCommittedPage && (
                        <p className="py-4 text-center text-muted-foreground">
                          尚未加载该子任务的提交差异。
                        </p>
                      )}

                    {targetOnline && currentCommittedPage && (
                      <div data-committed-job={activeCommittedJobId} className="space-y-2.5">
                        {(currentCommittedPage.before || currentCommittedPage.after) && (
                          <div className="flex flex-wrap items-center gap-1.5 rounded-xl border border-border/80 bg-background p-2 font-mono text-[11px]">
                            <GitBranch className="size-3.5 shrink-0 text-accent-foreground" />
                            <span>{formatGitHeadLabel(currentCommittedPage.before, 'before')}</span>
                            <span className="text-muted-foreground">→</span>
                            <span>{formatGitHeadLabel(currentCommittedPage.after, 'after')}</span>
                          </div>
                        )}

                        {committedLimitation && (
                          <div
                            role="status"
                            data-git-limitation="true"
                            className="flex items-start gap-1.5 rounded-xl border border-amber-600/30 bg-amber-50 p-2 text-[11px] text-amber-900"
                          >
                            <AlertTriangle className="mt-0.5 size-3.5 shrink-0" />
                            <span>限制说明：{formatLimitation(committedLimitation)}</span>
                          </div>
                        )}

                        {currentCommittedPage.text.trim() ? (
                          <pre
                            dir="ltr"
                            className="overflow-x-auto rounded-xl border border-border/80 bg-background p-2.5 font-mono text-[11px] leading-5 whitespace-pre-wrap wrap-anywhere"
                          >
                            {currentCommittedPage.text}
                          </pre>
                        ) : (
                          committedEmpty && (
                            <p
                              data-committed-empty-state={committedEmpty.kind}
                              className={cn(
                                'py-3 text-center',
                                committedEmpty.canShowNoChanges
                                  ? 'text-muted-foreground'
                                  : 'text-amber-900',
                              )}
                            >
                              {committedEmpty.notice}
                            </p>
                          )
                        )}

                        {currentCommittedPage.next_cursor !== undefined && (
                          <Button
                            type="button"
                            variant="outline"
                            size="xs"
                            disabled={committedLoading}
                            className="w-full rounded-xl"
                            onClick={() =>
                              void loadCommittedDiff(
                                activeCommittedJobId,
                                currentCommittedPage.next_cursor,
                              )
                            }
                          >
                            加载更多提交摘要
                          </Button>
                        )}

                        {committedPaths.length > 0 && (
                          <div className="space-y-1">
                            <div className="text-[11px] font-medium text-muted-foreground">
                              按文件查看提交 Diff
                            </div>
                            <div className="flex flex-col gap-1">
                              {committedPaths.map((filePath) => (
                                <button
                                  key={filePath}
                                  type="button"
                                  data-committed-path={filePath}
                                  onClick={() =>
                                    void loadCommittedFileDiff(activeCommittedJobId, filePath)
                                  }
                                  className={cn(
                                    'flex items-center gap-1.5 rounded-lg border px-2 py-1 text-left font-mono text-[11px] transition-colors',
                                    currentCommittedFilePath === filePath
                                      ? 'border-primary/40 bg-secondary text-foreground'
                                      : 'border-border/75 bg-background hover:bg-muted/60',
                                  )}
                                >
                                  <GitCommitHorizontal className="size-3 shrink-0 text-accent-foreground" />
                                  <span className="truncate">{filePath}</span>
                                </button>
                              ))}
                            </div>
                          </div>
                        )}

                        {currentCommittedFilePath && (
                          <div className="space-y-2 border-t border-border/70 pt-2">
                            <div className="flex items-center justify-between gap-2 font-mono text-[11px] font-medium">
                              <span className="truncate">{currentCommittedFilePath}</span>
                              <Button
                                type="button"
                                variant="ghost"
                                size="icon-xs"
                                aria-label="关闭提交文件 Diff"
                                onClick={() => {
                                  gitReqRef.current.committedFile++;
                                  setCommittedFileLoading(false);
                                  setCommittedFileJobId('');
                                  setCommittedFilePath('');
                                  setCommittedFileDiff('');
                                  setCommittedFileCursor(undefined);
                                  setCommittedFileError('');
                                }}
                              >
                                <X className="size-3.5" />
                              </Button>
                            </div>
                            {currentCommittedFileError && (
                              <p className="text-destructive">{currentCommittedFileError}</p>
                            )}
                            {committedFileLoading && !currentCommittedFileDiff ? (
                              <div className="flex items-center gap-1.5 py-3 text-muted-foreground">
                                <LoaderCircle className="size-3.5 motion-safe:animate-spin" />
                                <span>正在加载提交 Diff…</span>
                              </div>
                            ) : !currentCommittedFileError || currentCommittedFileDiff ? (
                              <DiffLines text={currentCommittedFileDiff} />
                            ) : null}
                            {currentCommittedFileCursor !== undefined && (
                              <Button
                                type="button"
                                variant="outline"
                                size="xs"
                                disabled={committedFileLoading}
                                className="w-full rounded-xl"
                                onClick={() =>
                                  void loadCommittedFileDiff(
                                    activeCommittedJobId,
                                    currentCommittedFilePath,
                                    currentCommittedFileCursor,
                                  )
                                }
                              >
                                加载更多提交 Diff
                              </Button>
                            )}
                          </div>
                        )}
                      </div>
                    )}
                  </>
                )}
              </div>
            )}
          </ScrollArea>
        </TabsContent>
      </Tabs>

      <RevokeBindingDialog
        open={revokeDialogOpen}
        onOpenChange={setRevokeDialogOpen}
        binding={binding}
        targetLabel={targetLabel}
        targetOnline={targetOnline}
        busy={revoking}
        onConfirm={() => {
          setRevokeDialogOpen(false);
          onRevoke();
        }}
      />
    </aside>
  );
}

function ChildJobRow({
  child,
  stopping,
  targetOnline,
  onSelect,
  onStop,
}: {
  child: Job;
  stopping: boolean;
  targetOnline: boolean;
  onSelect: () => void;
  onStop: () => void;
}) {
  const isCommand = child.kind === 'terminal';
  const stateText = child.reviewing ? '代审中' : child.approval_id ? '等待审批' : labels[child.state];

  return (
    <div
      data-child-job={child.id}
      className="flex items-start gap-2 rounded-xl border border-border/80 bg-background p-2.5 transition-colors hover:border-border"
    >
      <button type="button" onClick={onSelect} className="flex min-w-0 flex-1 flex-col gap-1 text-left">
        <div className="flex w-full min-w-0 items-center gap-1.5">
          {isCommand ? (
            <SquareTerminal className="size-3.5 shrink-0 text-muted-foreground" aria-hidden="true" />
          ) : (
            <FileCode2 className="size-3.5 shrink-0 text-accent-foreground" aria-hidden="true" />
          )}
          <span
            className={cn('min-w-0 flex-1 truncate text-xs font-semibold', isCommand && 'font-mono')}
          >
            {child.title}
          </span>
        </div>
        <div className="flex flex-wrap items-center gap-1.5 text-[11px] text-muted-foreground">
          <span
            aria-hidden="true"
            className={cn(
              'size-1.5 rounded-full bg-muted-foreground/50',
              child.state === 'running' && 'bg-primary',
              (child.approval_id ||
                child.reviewing ||
                child.state === 'queued' ||
                child.state === 'stopping') &&
                'bg-amber-600',
              (child.state === 'failed' || child.state === 'interrupted') && 'bg-destructive',
            )}
          />
          <span>
            {isCommand ? '命令' : harnessName(child.agent || 'agent')} · {stateText}
          </span>
          {(child.review || (child.agent === 'codex' && child.permission === 'read-only')) && (
            <Badge variant="secondary" className="h-4 rounded-full px-1.5 text-[10px]">
              只读 Review
            </Badge>
          )}
          {child.run_limit_exceeded && (
            <Badge variant="destructive" className="h-4 rounded-full px-1.5 text-[10px]">
              超时退出
            </Badge>
          )}
          <code className="ml-auto font-mono text-[10px]">{child.id.slice(0, 7)}</code>
        </div>
        {child.started > 0 && (
          <span className="text-[10px] text-muted-foreground tabular-nums">
            {formatUnixTime(child.started)}
          </span>
        )}
      </button>
      {live(child) && (
        <Button
          type="button"
          size="xs"
          variant="outline"
          disabled={stopping || !targetOnline || child.state === 'stopping'}
          aria-label={`停止子任务 ${child.title}`}
          className="h-7 shrink-0 gap-1 rounded-lg border-destructive/30 px-2 text-[11px] text-destructive hover:bg-destructive/10"
          onClick={onStop}
        >
          <Square className="size-3" />
          停止
        </Button>
      )}
    </div>
  );
}

function ChildJobDetail({
  binding,
  parentJobId,
  child,
  remote,
  targetOnline,
  bindingValid,
  codexAvailable,
  sessionRunning,
  stopping,
  onBack,
  onStop,
  onUpdated,
  onCreated,
  onUnknownOp,
  onOpenApprovals,
  toast,
}: {
  binding: Binding;
  parentJobId: string;
  child: Job;
  remote: Session['remote'];
  targetOnline: boolean;
  bindingValid: boolean;
  codexAvailable: boolean;
  sessionRunning: boolean;
  stopping: boolean;
  onBack: () => void;
  onStop: () => void;
  onUpdated: (job: Job) => void;
  onCreated: (job: Job, origin?: ChildCreationOrigin) => boolean | void;
  onUnknownOp: (op: { id: string; text: string } | null, bindingId?: string) => boolean | void;
  onOpenApprovals?: () => void;
  toast: (msg: string) => void;
}) {
  const outputRef = useRef<HTMLPreElement>(null);
  const offsetRef = useRef(0);
  const activeChildIdRef = useRef(child.id);
  const activeBindingIdRef = useRef(binding.binding_id);
  const mountedRef = useRef(true);
  const [truncated, setTruncated] = useState(false);
  const [steerInput, setSteerInput] = useState('');
  const [steeringIds, setSteeringIds] = useState<Set<string>>(() => new Set());
  const [resumeInput, setResumeInput] = useState('');
  const [resumingIds, setResumingIds] = useState<Set<string>>(() => new Set());
  const [stdinInput, setStdinInput] = useState('');
  const [sendingStdinIds, setSendingStdinIds] = useState<Set<string>>(() => new Set());
  const steering = steeringIds.has(child.id);
  const resuming = resumingIds.has(child.id);
  const sendingStdin = sendingStdinIds.has(child.id);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  useEffect(() => {
    activeChildIdRef.current = child.id;
    activeBindingIdRef.current = binding.binding_id;
  }, [child.id, binding.binding_id]);

  useEffect(() => {
    offsetRef.current = 0;
    setTruncated(false);
    setSteerInput('');
    setResumeInput('');
    if (outputRef.current) outputRef.current.textContent = '';
  }, [child.id]);

  useEffect(() => {
    if (!targetOnline) return;
    let version: string | undefined;
    return watch(async (signal) => {
      const wait = version !== undefined ? { wait_ms: 12000, version } : {};
      const page = await remote.peer<JobPage>(binding.target, 'job.read', {
        binding_id: binding.binding_id,
        id: child.id,
        offset: offsetRef.current,
        ...wait,
      });
      const node = outputRef.current;
      if (!node || signal.aborted) return;
      if (!offsetRef.current) node.textContent = '';
      if (page.truncated) setTruncated(true);
      if (page.output) node.append(page.output);
      if (!node.firstChild) {
        node.textContent = live(page.status)
          ? '等待目标机输出…'
          : page.result || page.status.error || '子任务已结束，没有输出。';
      }
      node.scrollTop = node.scrollHeight;
      onUpdated(page.status);
      offsetRef.current = page.offset;
      if (page.more) return 0;
      if (!live(page.status)) return;
      if (page.status.version) version = page.status.version;
      return 0;
    }, toast);
  }, [targetOnline, remote, binding.target, binding.binding_id, child.id, onUpdated, toast]);

  const canSteer =
    bindingValid &&
    targetOnline &&
    child.kind === 'agent' &&
    child.state === 'running' &&
    Boolean(child.can_steer) &&
    Boolean(child.turn_id);

  const isCompletedBoundCodexReview =
    child.kind === 'agent' &&
    child.agent === 'codex' &&
    child.state === 'done' &&
    child.binding_id === binding.binding_id &&
    Boolean(child.review || child.permission === 'read-only');

  const canResumeReview =
    isCompletedBoundCodexReview && bindingValid && targetOnline && codexAvailable && !sessionRunning;

  const isRunningBoundCommand =
    child.kind === 'terminal' &&
    !child.interactive &&
    child.state === 'running' &&
    Boolean(child.pid) &&
    child.binding_id === binding.binding_id;

  const canSendCommandInput =
    isRunningBoundCommand &&
    bindingValid &&
    targetOnline &&
    (binding.control_mode === 'full' ||
      binding.control_mode === 'yolo' ||
      (binding.control_mode === 'workspace' && binding.workspace_exec === true));

  async function sendCommandInput(eofOnly = false) {
    const requestChildId = child.id;
    const requestBindingId = binding.binding_id;
    if (!canSendCommandInput || sendingStdinIds.has(requestChildId)) return;
    if (!eofOnly && !stdinInput) return;
    setSendingStdinIds((prev) => new Set(prev).add(requestChildId));
    onUnknownOp(null, requestBindingId);
    try {
      const result = await remote.mutate<{
        approval_id?: string;
        status?: string;
        bytes?: number;
        eof?: boolean;
      }>(binding.target, 'job.input', {
        binding_id: requestBindingId,
        id: requestChildId,
        ...(eofOnly ? { eof: true } : { data: stdinInput + '\n' }),
      });
      if (
        !eofOnly &&
        shouldClearChildDraftOnSettle(
          mountedRef.current,
          activeBindingIdRef.current,
          requestBindingId,
          activeChildIdRef.current,
          requestChildId,
        )
      ) {
        setStdinInput('');
      }
      if (mountedRef.current && activeBindingIdRef.current === requestBindingId) {
        if (result?.status === 'pending' && result.approval_id) {
          toast('已提交进程输入审批，请在「审批」标签确认');
          onOpenApprovals?.();
        } else if (result?.status === 'reviewing') {
          toast('进程输入已提交，正在由代审评估…');
        } else {
          toast(eofOnly ? '已发送 EOF 关闭进程标准输入' : '已向运行中命令发送输入');
        }
      }
    } catch (error) {
      if (error instanceof UnknownOperation) {
        const hint = formatUnknownOperationHint(error);
        if (onUnknownOp({ id: error.operation_id, text: hint }, requestBindingId) !== false) {
          toast(hint);
        }
      } else if (mountedRef.current && activeBindingIdRef.current === requestBindingId) {
        toast(message(error));
      }
    } finally {
      if (mountedRef.current) {
        setSendingStdinIds((prev) => {
          if (!prev.has(requestChildId)) return prev;
          const next = new Set(prev);
          next.delete(requestChildId);
          return next;
        });
      }
    }
  }

  async function sendSteer() {
    const text = steerInput.trim();
    const requestChildId = child.id;
    const requestBindingId = binding.binding_id;
    if (!text || !canSteer || !child.turn_id || steeringIds.has(requestChildId)) return;
    setSteeringIds((prev) => new Set(prev).add(requestChildId));
    onUnknownOp(null);
    try {
      await remote.mutate(binding.target, 'agent.steer', {
        binding_id: requestBindingId,
        id: requestChildId,
        message: text,
        expected_turn_id: child.turn_id,
      });
      if (
        shouldClearChildDraftOnSettle(
          mountedRef.current,
          activeBindingIdRef.current,
          requestBindingId,
          activeChildIdRef.current,
          requestChildId,
        )
      ) {
        setSteerInput('');
      }
      if (mountedRef.current && activeBindingIdRef.current === requestBindingId) {
        toast('已向目标子任务追加指令');
      }
    } catch (error) {
      if (error instanceof UnknownOperation) {
        const hint = formatUnknownOperationHint(error);
        if (onUnknownOp({ id: error.operation_id, text: hint }, requestBindingId) !== false) {
          toast(hint);
        }
      } else if (mountedRef.current && activeBindingIdRef.current === requestBindingId) {
        toast(message(error));
      }
    } finally {
      if (mountedRef.current) {
        setSteeringIds((prev) => {
          if (!prev.has(requestChildId)) return prev;
          const next = new Set(prev);
          next.delete(requestChildId);
          return next;
        });
      }
    }
  }

  async function sendResumeReview() {
    const text = resumeInput.trim();
    const requestChildId = child.id;
    const requestBindingId = binding.binding_id;
    if (!text || !canResumeReview || resumingIds.has(requestChildId)) return;
    setResumingIds((prev) => new Set(prev).add(requestChildId));
    onUnknownOp(null, requestBindingId);
    try {
      // Resume completed bound Codex Review without review:true or local files;
      // target retains read-only permission and active binding_id from parent.
      const created = await remote.mutate<Job>(binding.target, 'agent.start', {
        binding_id: requestBindingId,
        parent_job: parentJobId,
        agent: 'codex',
        parent: requestChildId,
        prompt: text,
      });
      if (
        shouldClearChildDraftOnSettle(
          mountedRef.current,
          activeBindingIdRef.current,
          requestBindingId,
          activeChildIdRef.current,
          requestChildId,
        )
      ) {
        setResumeInput('');
      }
      const applied = onCreated(created, {
        bindingId: requestBindingId,
        selectedChildId: requestChildId,
      });
      if (applied !== false) {
        toast('已继续只读 Codex Review');
      }
    } catch (error) {
      if (error instanceof UnknownOperation) {
        const hint = formatUnknownOperationHint(error);
        if (onUnknownOp({ id: error.operation_id, text: hint }, requestBindingId) !== false) {
          toast(hint);
        }
      } else if (mountedRef.current && activeBindingIdRef.current === requestBindingId) {
        toast(message(error));
      }
    } finally {
      if (mountedRef.current) {
        setResumingIds((prev) => {
          if (!prev.has(requestChildId)) return prev;
          const next = new Set(prev);
          next.delete(requestChildId);
          return next;
        });
      }
    }
  }

  return (
    <div id="childJobDetail" data-child-id={child.id} className="flex min-h-0 flex-1 flex-col">
      <div className="flex shrink-0 items-center gap-2 border-b border-border/75 bg-background/80 px-3 py-2">
        <Button
          type="button"
          variant="ghost"
          size="icon-xs"
          aria-label="返回子任务列表"
          onClick={onBack}
        >
          <ArrowLeft className="size-4" />
        </Button>
        <div className="min-w-0 flex-1">
          <p className="truncate text-xs font-semibold text-foreground" title={child.title}>
            {child.title}
          </p>
          <p className="flex items-center gap-1.5 text-[11px] text-muted-foreground">
            <span>
              {child.reviewing ? '代审中' : child.approval_id ? '等待审批' : labels[child.state]}
            </span>
            {(child.review || (child.agent === 'codex' && child.permission === 'read-only')) && (
              <span>· 只读 Review</span>
            )}
            {child.exit_code != null && <span>· 退出码 {child.exit_code}</span>}
            <code className="font-mono">{child.id.slice(0, 7)}</code>
          </p>
        </div>
        {live(child) && (
          <Button
            type="button"
            id="stopChildJob"
            variant="destructive"
            size="xs"
            disabled={stopping || !targetOnline || child.state === 'stopping'}
            onClick={onStop}
          >
            <Square className="size-3" />
            停止
          </Button>
        )}
      </div>

      {truncated && (
        <div className="shrink-0 border-b border-amber-600/20 bg-amber-50 px-3 py-1 text-[11px] text-amber-900">
          日志已发生轮转，以下从最新可用起点继续显示。
        </div>
      )}

      <pre
        ref={outputRef}
        id="childJobOutput"
        role="log"
        aria-label="子任务日志输出"
        className="min-h-0 flex-1 overflow-auto overscroll-contain bg-background p-3 font-mono text-xs leading-5 whitespace-pre-wrap wrap-anywhere text-foreground"
      />

      {isRunningBoundCommand && (
        <form
          id="childCommandInputForm"
          data-command-input={child.id}
          className="flex shrink-0 items-center gap-1.5 border-t border-border/75 bg-background p-2.5"
          onSubmit={(e) => {
            e.preventDefault();
            void sendCommandInput(false);
          }}
        >
          <Input
            id="childCommandInput"
            aria-label="向运行中命令发送标准输入"
            placeholder={
              !targetOnline
                ? '目标设备离线，无法发送输入'
                : !bindingValid
                  ? '绑定已失效或已解除，不可发送输入'
                  : '输入内容并按回车发送（自动换行）…'
            }
            disabled={!canSendCommandInput || sendingStdin}
            value={stdinInput}
            onChange={(e) => setStdinInput(e.target.value)}
            className="h-8 font-mono text-xs"
          />
          <Button
            type="submit"
            id="childCommandInputSend"
            size="sm"
            disabled={!canSendCommandInput || !stdinInput || sendingStdin}
            className="h-8 shrink-0 gap-1 px-2.5 text-xs"
          >
            {sendingStdin ? (
              <LoaderCircle className="size-3.5 motion-safe:animate-spin" />
            ) : (
              <Send className="size-3.5" />
            )}
            发送
          </Button>
          <Button
            type="button"
            id="childCommandInputEof"
            size="sm"
            variant="outline"
            title="发送 EOF 关闭标准输入流"
            disabled={!canSendCommandInput || sendingStdin}
            className="h-8 shrink-0 px-2 font-mono text-[11px]"
            onClick={() => void sendCommandInput(true)}
          >
            EOF
          </Button>
        </form>
      )}

      {child.kind === 'agent' && child.state === 'running' && (
        <form
          className="flex shrink-0 items-center gap-1.5 border-t border-border/75 bg-background p-2.5"
          onSubmit={(e) => {
            e.preventDefault();
            void sendSteer();
          }}
        >
          <Input
            id="childSteerInput"
            aria-label="向子任务追加指令"
            placeholder={
              !bindingValid
                ? '绑定已失效或已解除，不可追加指令'
                : !child.can_steer || !child.turn_id
                  ? '等待当前轮次就绪后可追加…'
                  : '向该目标子任务追加指令…'
            }
            disabled={!canSteer || steering}
            value={steerInput}
            onChange={(e) => setSteerInput(e.target.value)}
            className="h-8 text-xs"
          />
          <Button
            type="submit"
            id="childSteerSend"
            size="sm"
            disabled={!canSteer || !steerInput.trim() || steering}
            className="h-8 shrink-0 gap-1 px-2.5 text-xs"
          >
            {steering ? (
              <LoaderCircle className="size-3.5 motion-safe:animate-spin" />
            ) : (
              <Send className="size-3.5" />
            )}
            追加
          </Button>
        </form>
      )}

      {isCompletedBoundCodexReview && (
        <form
          id="childReviewResumeForm"
          data-review-resume={child.id}
          className="shrink-0 space-y-1.5 border-t border-border/75 bg-background p-2.5"
          onSubmit={(e) => {
            e.preventDefault();
            void sendResumeReview();
          }}
        >
          <div className="flex flex-wrap items-center justify-between gap-1.5 text-[11px]">
            <span className="flex items-center gap-1 font-medium text-foreground">
              <ShieldCheck className="size-3.5 text-accent-foreground" aria-hidden="true" />
              继续只读 Review
            </span>
            <span className="text-[10px] text-muted-foreground">
              沿用只读权限与当前绑定 · 不支持本机附件
            </span>
          </div>
          <div className="flex items-center gap-1.5">
            <Input
              id="childReviewResumeInput"
              aria-label="继续只读 Codex Review"
              placeholder={
                !targetOnline
                  ? '目标设备离线，恢复在线后可继续审查'
                  : !bindingValid
                    ? '当前绑定已失效或已解除，不可继续审查'
                    : !codexAvailable
                      ? '目标设备未检测到 Codex，不可继续审查'
                      : sessionRunning
                        ? '该 Review 会话已有运行中轮次，请前往运行中任务追加'
                        : '输入追问或补充审查要求（保持只读）…'
              }
              disabled={!canResumeReview || resuming}
              value={resumeInput}
              onChange={(e) => setResumeInput(e.target.value)}
              className="h-8 text-xs"
            />
            <Button
              type="submit"
              id="childReviewResumeSend"
              size="sm"
              disabled={!canResumeReview || !resumeInput.trim() || resuming}
              className="h-8 shrink-0 gap-1 px-2.5 text-xs"
            >
              {resuming ? (
                <LoaderCircle className="size-3.5 motion-safe:animate-spin" />
              ) : (
                <Send className="size-3.5" />
              )}
              继续
            </Button>
          </div>
        </form>
      )}
    </div>
  );
}

function ApprovalMaterialCard({
  item,
  loaded,
  loading,
  deciding,
  bindingValid,
  targetOnline,
  nowMs,
  onReload,
  onDecide,
  onJumpJob,
}: {
  item: ApprovalSummary;
  loaded?: LoadedApproval;
  loading: boolean;
  deciding: boolean;
  bindingValid: boolean;
  targetOnline: boolean;
  nowMs: number;
  onReload: () => void;
  onDecide: (allow: boolean) => void;
  onJumpJob: (jobId: string) => void;
}) {
  const currentLoaded =
    item.state === 'pending' && loaded && loaded.action_digest === item.action_digest
      ? loaded
      : undefined;
  const allowEnabled =
    canApproveMaterial(item, currentLoaded, bindingValid, targetOnline, nowMs) && !deciding;
  const denyEnabled = item.state === 'pending' && targetOnline && !deciding;
  const turnWide = isTurnWideApproval(currentLoaded);
  const expired = Number.isFinite(item.expires_at) && item.expires_at * 1000 <= nowMs;
  const parsed = currentLoaded?.parsed;

  return (
    <section
      id="approvalMaterialCard"
      data-approval-id={item.id}
      data-approval-digest={item.action_digest}
      className="space-y-2.5 rounded-2xl border border-amber-600/35 bg-background p-3 text-xs shadow-2xs"
    >
      <div className="flex items-start justify-between gap-2">
        <div className="min-w-0">
          <h3 className="flex items-center gap-1.5 font-semibold text-foreground">
            <ShieldQuestion className="size-4 shrink-0 text-amber-700" aria-hidden="true" />
            <span>{actionLabel(item.action)}</span>
          </h3>
          <p className="mt-0.5 flex flex-wrap items-center gap-2 text-[11px] text-muted-foreground">
            <code className="font-mono" title={item.action_digest}>
              摘要 {item.action_digest.slice(0, 12)}
            </code>
            <span className="inline-flex items-center gap-1 tabular-nums">
              <Clock className="size-3" />
              {formatExpiryRemaining(item.expires_at, nowMs)}
            </span>
          </p>
        </div>
        <div className="flex shrink-0 items-center gap-1">
          {item.job_id && (
            <Button
              type="button"
              variant="ghost"
              size="xs"
              className="h-7 px-2 text-[11px]"
              onClick={() => onJumpJob(item.job_id!)}
            >
              查看任务
            </Button>
          )}
          <Button
            type="button"
            variant="ghost"
            size="icon-xs"
            aria-label="重新加载审批材料"
            disabled={loading || !targetOnline || item.state !== 'pending'}
            onClick={onReload}
          >
            <RefreshCw className={cn('size-3.5', loading && 'motion-safe:animate-spin')} />
          </Button>
        </div>
      </div>

      {item.state === 'reviewing' && (
        <div className="flex items-center gap-2 rounded-xl border border-primary/25 bg-primary/8 px-2.5 py-2 text-primary">
          <LoaderCircle className="size-3.5 shrink-0 motion-safe:animate-spin" />
          <span>Go 代审模型正在评估此操作；若需本人判断将自动转入人工确认。</span>
        </div>
      )}

      {turnWide && (
        <div
          data-turn-wide-approval="true"
          className="flex items-start gap-1.5 rounded-xl border border-destructive/35 bg-destructive/8 px-2.5 py-2 text-destructive"
        >
          <ShieldAlert className="mt-0.5 size-3.5 shrink-0" />
          <span>此申请涉及整轮权限授权，仅限本人核对后决定，请确认范围与结束条件。</span>
        </div>
      )}

      {loading && item.state === 'pending' && (
        <div className="flex items-center gap-2 py-4 text-muted-foreground">
          <LoaderCircle className="size-3.5 motion-safe:animate-spin" />
          <span>正在经端到端加密分页读取完整审批材料…</span>
        </div>
      )}

      {!loading && currentLoaded?.error && (
        <div
          role="alert"
          data-approval-error="true"
          className="space-y-1.5 rounded-xl border border-destructive/30 bg-destructive/8 p-2.5 text-destructive"
        >
          <p className="font-medium">{currentLoaded.error}</p>
          <Button type="button" size="xs" variant="outline" onClick={onReload}>
            重新加载核对
          </Button>
        </div>
      )}

      {!loading && currentLoaded?.complete && parsed && (
        <div className="space-y-2">
          {currentLoaded.pages > 1 && (
            <p className="text-[11px] text-foreground">
              已完整加载 {currentLoaded.pages} 页审批材料并完成摘要校验。
            </p>
          )}
          <ApprovalMaterialDetails action={item.action} parsed={parsed} compact />
        </div>
      )}

      <Separator />

      <div className="flex items-center justify-between gap-2">
        <span className="text-[11px] text-muted-foreground">
          {expired
            ? '审批已过期'
            : !bindingValid
              ? '绑定已失效，不可批准'
              : item.state === 'reviewing'
                ? '等待代审结果'
                : allowEnabled
                  ? '摘要已校验，可决定'
                  : '完整材料核验通过后可批准'}
        </span>
        <div className="flex shrink-0 items-center gap-1.5">
          <Button
            type="button"
            data-approval-deny={item.id}
            variant="outline"
            size="sm"
            disabled={!denyEnabled}
            onClick={() => onDecide(false)}
          >
            拒绝
          </Button>
          <Button
            type="button"
            data-approval-allow={item.id}
            size="sm"
            disabled={!allowEnabled}
            onClick={() => onDecide(true)}
          >
            {deciding && <LoaderCircle className="size-3.5 motion-safe:animate-spin" />}
            允许本次
          </Button>
        </div>
      </div>
    </section>
  );
}

function GitStatusGroup({
  title,
  entries,
  selected,
  onSelect,
}: {
  title: string;
  entries: GitStatusEntry[];
  selected?: string;
  onSelect?: (entry: GitStatusEntry) => void;
}) {
  if (!entries.length) return null;
  return (
    <div className="space-y-1">
      <div className="flex items-center justify-between text-[11px] font-medium text-muted-foreground">
        <span>{title}</span>
        <span className="tabular-nums">{entries.length}</span>
      </div>
      <div className="flex flex-col gap-1">
        {entries.map((entry) =>
          onSelect ? (
            <button
              key={`${title}:${entry.path}`}
              type="button"
              data-git-file={entry.path}
              data-git-staged={entry.staged ? 'true' : 'false'}
              onClick={() => onSelect(entry)}
              className={cn(
                'flex items-center gap-2 rounded-lg border px-2 py-1.5 text-left font-mono text-[11px] transition-colors',
                selected === entry.path
                  ? 'border-primary/40 bg-secondary text-foreground'
                  : 'border-border/75 bg-background hover:bg-muted/60',
              )}
            >
              <span className="w-4 shrink-0 text-center font-semibold text-accent-foreground">
                {entry.code}
              </span>
              <span className="min-w-0 flex-1 truncate">{entry.path}</span>
            </button>
          ) : (
            <div
              key={`${title}:${entry.path}`}
              data-git-untracked={entry.path}
              className="flex items-center gap-2 rounded-lg border border-dashed border-border/80 bg-background/70 px-2 py-1.5 font-mono text-[11px] text-muted-foreground"
            >
              <span className="w-4 shrink-0 text-center font-semibold">??</span>
              <span className="min-w-0 flex-1 truncate">{entry.path}</span>
              <span className="shrink-0 font-sans text-[10px]">未跟踪</span>
            </div>
          ),
        )}
      </div>
    </div>
  );
}
