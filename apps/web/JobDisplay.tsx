import { useEffect, useRef, useState } from 'react';
import {
  Activity,
  AlertTriangle,
  ArrowDown,
  ArrowRightLeft,
  Bot,
  CheckCircle2,
  ChevronDown,
  ChevronUp,
  Copy,
  LoaderCircle,
  MonitorOff,
  PanelRight,
  Plus,
  ShieldAlert,
  Square,
  XCircle,
} from 'lucide-react';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Empty, EmptyDescription, EmptyHeader, EmptyMedia, EmptyTitle } from '@/components/ui/empty';
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip';
import { cn } from '@/lib/utils';
import { remoteToolLabel } from './control';
import { useFleet } from './fleet';
import {
  labels,
  live,
  message,
  settingsText,
  type Job,
  type JobPage,
  type Session,
  type Tab,
  type ToolActivity,
} from './types';
import { watch } from './watch';
import { ApprovalPanel } from './ApprovalPanel';
import { HubConversationContext } from './ConversationThread';
import { permissionLabel } from './PermissionPicker';
import { TokenUsageBar } from './TokenUsageBar';
import { basenameOf } from './workspacePath';

type Props = {
  session: Session;
  displayName: string;
  job?: Job;
  tab: Tab;
  wide?: boolean;
  hasWorkspaceHistory?: boolean;
  workspace?: string;
  defaultProject?: string;
  pendingRemoteApprovals?: number;
  runningRemoteChildren?: number;
  onOpenControlPanel?: (tab?: 'jobs' | 'approvals' | 'activity' | 'git') => void;
  onChange: (job: Job) => void;
  fresh: () => void;
};

export function toolActivityStateLabel(state: ToolActivity['state']) {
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

function atEnd(output: HTMLElement) {
  return output.scrollHeight - output.scrollTop - output.clientHeight < 40;
}

function tailText(text: string, limit = 6000) {
  const trimmed = text.trim();
  if (!trimmed || trimmed.length <= limit) return trimmed;
  const chars = Array.from(trimmed);
  return chars.length <= limit ? trimmed : chars.slice(-limit).join('');
}

export function JobDisplay({
  session,
  displayName,
  job,
  tab,
  wide = false,
  hasWorkspaceHistory = false,
  workspace,
  defaultProject,
  pendingRemoteApprovals = 0,
  runningRemoteChildren = 0,
  onOpenControlPanel,
  onChange,
  fresh,
}: Props) {
  const { remote, target, available, toast } = session;
  const { openPanel } = useFleet();
  const output = useRef<HTMLPreElement>(null);
  const latestResult = useRef<string | null>(null);
  const [canHandoff, setCanHandoff] = useState(false);
  const [showTail, setShowTail] = useState(false);
  const [activityExpanded, setActivityExpanded] = useState(false);
  const [stopping, setStopping] = useState(false);
  const [refresh, setRefresh] = useState(0);
  const offset = useRef(0);
  const id = job?.id;

  useEffect(() => {
    if (!available || !id || tab !== 'agent') return;
    let version: string | undefined;
    return watch(async (signal) => {
      // The first read after reconnect always asks for missing bytes immediately.
      // Hold subsequent reads until status or output changes.
      const wait = version !== undefined ? { wait_ms: 12000, version } : {};
      const page = await remote.peer<JobPage>(target, 'job.read', {
        id,
        offset: offset.current,
        ...wait,
      });
      const node = output.current;
      if (!node || signal.aborted) return;
      const current = page.status;
      const follow = !offset.current || atEnd(node);
      // Append only the new UTF-8 page. Replacing the entire log on each
      // update discards the user's text selection in large terminal outputs.
      if (!offset.current) {
        node.textContent = '';
        latestResult.current = null;
      }
      if (page.result != null) latestResult.current = page.result;
      if (page.output) node.append(page.output);
      if (!node.firstChild)
        node.textContent = live(current)
          ? '等待输出…'
          : page.result || current.error || '进程已结束，没有输出。';
      if (follow) node.scrollTop = node.scrollHeight;
      setShowTail(!atEnd(node));
      onChange(current);
      offset.current = page.offset;
      if (page.more) return 0;
      if (!live(current)) {
        setCanHandoff(true);
        return;
      }
      if (!current.version) throw Error('任务状态缺少版本号');
      version = current.version;
      return 0;
    }, toast);
  }, [remote, target, available, id, tab, toast, onChange, refresh]);

  async function stop() {
    if (!id || !available || stopping) return;
    setStopping(true);
    try {
      await remote.peer(target, 'job.stop', { id });
      toast('已请求停止');
      setRefresh((n) => n + 1);
    } catch (error) {
      toast(message(error));
    } finally {
      setStopping(false);
    }
  }

  function handoff() {
    if (!job || live(job)) return;
    const domText = output.current?.textContent?.trim() ?? '';
    const fallback =
      domText && domText !== '等待输出…' && domText !== '进程已结束，没有输出。'
        ? domText
        : (job.error ?? '');
    const raw = latestResult.current?.trim() || fallback;
    openPanel({ kind: 'handoff', job, summary: tailText(raw, 6000) });
  }

  if (!job) {
    const Icon = !available ? MonitorOff : Bot;
    return (
      <Empty
        id="blank"
        className={cn(
          'px-0',
          wide ? 'flex-none py-2 [@media(max-height:680px)]:py-0' : 'flex-auto py-4',
        )}
      >
        <EmptyHeader className="w-full max-w-md">
          <EmptyMedia
            variant="icon"
            className="mb-2 size-11 rounded-2xl border border-border/70 bg-muted/60 shadow-2xs sm:size-12 [@media(max-height:680px)]:hidden"
          >
            <Icon className="size-5.5 sm:size-6" aria-hidden="true" />
          </EmptyMedia>
          <EmptyTitle
            id="blankTitle"
            className="max-w-full text-xl font-semibold tracking-tight wrap-anywhere sm:text-2xl"
          >
            {!available ? '目标电脑离线' : '交给 ' + displayName + ' 处理'}
          </EmptyTitle>
          <EmptyDescription id="hint" className="text-xs text-balance sm:text-sm">
            {!available
              ? '启动电脑客户端后会自动连接。'
              : '选择模型与权限，添加参考文件或直接输入任务。'}
          </EmptyDescription>
          {available &&
            hasWorkspaceHistory &&
            workspace &&
            defaultProject &&
            workspace !== defaultProject && (
              <p
                data-blank-workspace={workspace}
                title={workspace}
                className="mt-2 max-w-full truncate rounded-full border border-border/75 bg-muted/50 px-2.5 py-0.5 font-mono text-[11px] text-accent-foreground"
              >
                工作区：{basenameOf(workspace)}
              </p>
            )}
        </EmptyHeader>
      </Empty>
    );
  }
  const isCommand = job.kind === 'terminal' && !job.interactive;
  const state = job.reviewing
    ? '代审中'
    : job.approval_id
      ? '等待审批'
      : job.streaming && job.state === 'running'
        ? '实时输出'
        : labels[job.state];
  const latestActivity = job.activity?.length ? job.activity[job.activity.length - 1] : undefined;
  return (
    <>
      <div className="flex min-w-0 items-center gap-1.5 sm:gap-2">
        <h2
          id="jobTitle"
          className={cn(
            'line-clamp-2 min-w-0 flex-1 text-[15px] font-semibold tracking-tight wrap-anywhere sm:text-lg',
            isCommand && 'font-mono',
          )}
          title={job.title}
        >
          {job.title}
        </h2>
        <Button
          id="stop"
          size="sm"
          variant="destructive"
          className="h-8 shrink-0 rounded-full px-3 text-xs sm:rounded-lg"
          hidden={!live(job)}
          disabled={stopping || !available || job.state === 'stopping'}
          onClick={stop}
        >
          <Square className="size-3.5" aria-hidden="true" />
          停止
        </Button>
        {!live(job) && (
          <Tooltip>
            <TooltipTrigger asChild>
              <Button
                id="handoff"
                disabled={!canHandoff}
                type="button"
                size="sm"
                variant="outline"
                aria-label="交给其他设备"
                className="h-8 shrink-0 rounded-full text-xs max-sm:size-8 max-sm:px-0 sm:rounded-lg"
                onClick={handoff}
              >
                <ArrowRightLeft className="size-3.5" aria-hidden="true" />
                <span className="max-sm:sr-only">交给其他设备</span>
              </Button>
            </TooltipTrigger>
            <TooltipContent side="bottom">交给其他设备</TooltipContent>
          </Tooltip>
        )}
        <Button
          id="fresh"
          size="sm"
          variant="outline"
          className="h-8 shrink-0 rounded-full px-2.5 text-xs sm:rounded-lg sm:px-3"
          onClick={fresh}
        >
          <Plus className="size-3.5" aria-hidden="true" />
          新任务
        </Button>
      </div>
      <div
        id="jobMeta"
        className="flex flex-wrap items-center gap-x-2 gap-y-1 text-[11px] wrap-anywhere text-muted-foreground sm:text-xs"
      >
        <Badge
          variant={job.state === 'failed' ? 'destructive' : 'secondary'}
          className="h-5 rounded-full px-2 text-[11px] font-medium"
        >
          {state}
        </Badge>
        <span>{isCommand ? '后台命令' : job.agent}</span>
        {job.permission && job.agent && <span>{permissionLabel(job.agent, job.permission)}</span>}
        {isCommand && job.exit_code != null && <span>退出码 {job.exit_code}</span>}
        <code className="font-mono text-[11px]">{job.id.slice(0, 10)}</code>
        {job.pid && <span>PID {job.pid}</span>}
        <Button
          size="xs"
          variant="ghost"
          className="h-5 rounded-full px-1.5 text-[11px] text-muted-foreground hover:text-foreground"
          title={job.id}
          onClick={() =>
            navigator.clipboard
              .writeText(job.id)
              .then(() => toast('已复制完整 ID'))
              .catch((e) => toast(message(e)))
          }
        >
          <Copy className="size-3" aria-hidden="true" />
          复制 ID
        </Button>
        {job.native_session && (
          <Badge
            variant="outline"
            data-native-session={job.native_session}
            title={'源于原生会话：' + job.native_session}
            className="h-5 rounded-full font-mono text-[10px] font-normal text-accent-foreground"
          >
            原生会话 {job.native_session.slice(0, 8)}
          </Badge>
        )}
        {hasWorkspaceHistory && job.workspace && defaultProject && job.workspace !== defaultProject && (
          <span
            data-job-workspace={job.workspace}
            title={job.workspace}
            className="font-mono text-[11px]"
          >
            目录 {basenameOf(job.workspace)}
          </span>
        )}
        {job.review && (
          <Badge variant="secondary" className="h-5 rounded-full text-[10px]">
            只读 Review
          </Badge>
        )}
        {job.run_limit_exceeded && (
          <Badge variant="destructive" className="h-5 rounded-full text-[10px]">
            已达运行时间上限
          </Badge>
        )}
        {job.kind === 'agent' && (
          <span
            className="line-clamp-2 basis-full text-foreground/80 sm:basis-auto"
            title={settingsText(job)}
          >
            {settingsText(job)}
          </span>
        )}
      </div>
      {job.remote_target && (pendingRemoteApprovals > 0 || latestActivity) && (
        <div
          id="remoteProgressStrip"
          className="flex min-w-0 flex-col gap-1.5 rounded-xl border border-border/70 bg-muted/35 px-2.5 py-1.5 text-xs"
        >
          <div className="flex min-w-0 flex-wrap items-center gap-2">
            {pendingRemoteApprovals > 0 && (
              <button
                type="button"
                id="inlinePendingApprovalButton"
                onClick={() => onOpenControlPanel?.('approvals')}
                className="inline-flex items-center gap-1.5 rounded-full bg-amber-600 px-2.5 py-0.5 text-[11px] font-medium text-white transition-colors hover:bg-amber-700"
              >
                <ShieldAlert className="size-3.5 shrink-0" aria-hidden="true" />
                <span>目标机有 {pendingRemoteApprovals} 项操作待审批 · 去处理</span>
              </button>
            )}
            {latestActivity && (
              <button
                type="button"
                data-latest-activity-state={latestActivity.state}
                title={
                  latestActivity.state === 'done'
                    ? '仅表示工具调用已返回，最终状态以任务与审批为准'
                    : undefined
                }
                onClick={() => onOpenControlPanel?.('activity')}
                className="inline-flex min-w-0 items-center gap-1.5 text-[11px] text-muted-foreground hover:text-foreground"
              >
                {latestActivity.state === 'running' ? (
                  <LoaderCircle
                    className="size-3.5 shrink-0 text-primary motion-safe:animate-spin"
                    aria-hidden="true"
                  />
                ) : latestActivity.state === 'done' ? (
                  <CheckCircle2 className="size-3.5 shrink-0 text-emerald-600" aria-hidden="true" />
                ) : latestActivity.state === 'failed' ? (
                  <XCircle className="size-3.5 shrink-0 text-destructive" aria-hidden="true" />
                ) : (
                  <Activity className="size-3.5 shrink-0 text-accent-foreground" aria-hidden="true" />
                )}
                <span className="truncate font-mono font-medium text-foreground/90">
                  {latestActivity.tool}
                </span>
                {remoteToolLabel(latestActivity.tool) && (
                  <span className="hidden shrink-0 text-[10px] text-muted-foreground sm:inline">
                    {remoteToolLabel(latestActivity.tool)}
                  </span>
                )}
                <span className="shrink-0">· {toolActivityStateLabel(latestActivity.state)}</span>
              </button>
            )}
            <div className="ml-auto flex shrink-0 items-center gap-2">
              {job.activity && job.activity.length > 1 && (
                <button
                  type="button"
                  data-toggle-inline-activity="true"
                  aria-expanded={activityExpanded}
                  onClick={() => setActivityExpanded((v) => !v)}
                  className="inline-flex items-center gap-0.5 rounded-full border border-border/70 bg-background/80 px-2 py-0.5 text-[10px] font-medium text-muted-foreground transition-colors hover:text-foreground tabular-nums"
                >
                  <span>最近 {job.activity.length} 步</span>
                  {activityExpanded ? (
                    <ChevronUp className="size-3" aria-hidden="true" />
                  ) : (
                    <ChevronDown className="size-3" aria-hidden="true" />
                  )}
                </button>
              )}
              {runningRemoteChildren > 0 && (
                <button
                  type="button"
                  onClick={() => onOpenControlPanel?.('jobs')}
                  className="inline-flex shrink-0 items-center gap-1 text-[11px] font-medium text-accent-foreground hover:underline"
                >
                  <PanelRight className="size-3" aria-hidden="true" />
                  <span>{runningRemoteChildren} 个子任务运行中</span>
                </button>
              )}
            </div>
          </div>

          {activityExpanded && job.activity && job.activity.length > 1 && (
            <ol data-inline-activity-list="true" className="space-y-1 border-t border-border/60 pt-1.5">
              {job.activity
                .slice()
                .reverse()
                .map((item) => {
                  const friendly = remoteToolLabel(item.tool);
                  return (
                    <li key={item.tool_use_id}>
                      <button
                        type="button"
                        onClick={() => onOpenControlPanel?.('activity')}
                        className="flex w-full min-w-0 items-center gap-1.5 rounded-lg px-1.5 py-1 text-left text-[11px] transition-colors hover:bg-background/80"
                      >
                        {item.state === 'running' ? (
                          <LoaderCircle
                            className="size-3 shrink-0 text-primary motion-safe:animate-spin"
                            aria-hidden="true"
                          />
                        ) : item.state === 'done' ? (
                          <CheckCircle2
                            className="size-3 shrink-0 text-emerald-600"
                            aria-hidden="true"
                          />
                        ) : item.state === 'failed' ? (
                          <XCircle className="size-3 shrink-0 text-destructive" aria-hidden="true" />
                        ) : (
                          <AlertTriangle className="size-3 shrink-0 text-amber-700" aria-hidden="true" />
                        )}
                        <span className="truncate font-mono text-foreground">{item.tool}</span>
                        {friendly && (
                          <span className="shrink-0 text-[10px] text-muted-foreground">{friendly}</span>
                        )}
                        <span className="ml-auto shrink-0 text-[10px] text-muted-foreground">
                          {toolActivityStateLabel(item.state)}
                        </span>
                      </button>
                    </li>
                  );
                })}
            </ol>
          )}
        </div>
      )}
      <TokenUsageBar job={job} />
      <HubConversationContext
        session={session}
        enabled={hasWorkspaceHistory}
        workspace={job.workspace || workspace || defaultProject || ''}
        job={job}
      />
      <div id="stream" className="relative my-0.5 min-h-24 flex-auto sm:my-1">
        <pre
          ref={output}
          id="output"
          className={cn(
            'absolute inset-0 overflow-auto overscroll-contain px-0.5 py-2 text-sm leading-relaxed whitespace-pre-wrap wrap-anywhere focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-ring sm:text-[15px] sm:leading-7',
            isCommand ? 'font-mono' : 'font-sans',
          )}
          role="log"
          aria-label="任务输出"
          tabIndex={0}
          onScroll={(event) => setShowTail(!atEnd(event.currentTarget))}
        />
        <Button
          id="tail"
          type="button"
          size="sm"
          variant="outline"
          className="absolute bottom-2.5 left-1/2 h-8 -translate-x-1/2 rounded-full bg-background/95 px-3 text-xs shadow-md backdrop-blur-sm"
          hidden={!showTail}
          onClick={() => {
            if (output.current) output.current.scrollTop = output.current.scrollHeight;
            setShowTail(false);
          }}
        >
          回到最新
          <ArrowDown className="size-3.5" aria-hidden="true" />
        </Button>
      </div>
      {job.approval_id && tab === 'agent' && (
        <ApprovalPanel key={job.approval_id} job={job} session={session} />
      )}
    </>
  );
}
