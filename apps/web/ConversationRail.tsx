import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { AlertCircle, Bot, LoaderCircle, RefreshCw, Search, SquareTerminal, X } from 'lucide-react';
import { Button } from '@/components/ui/button';
import {
  InputGroup,
  InputGroupAddon,
  InputGroupButton,
  InputGroupInput,
} from '@/components/ui/input-group';
import { ScrollArea } from '@/components/ui/scroll-area';
import { cn } from '@/lib/utils';
import type { RailView } from './drafts';
import { HarnessIcon } from './HarnessSelect';
import { harnessName } from './harnesses';
import { ModelLabel } from './ModelLabel';
import {
  labels,
  message,
  settingsText,
  type Catalog,
  type Conversation,
  type ConversationList,
  type HistorySource,
  type Job,
  type Session,
} from './types';
import { formatUnixTime, installedNativeSources, shortSourceLabel, sourceLabel } from './workspacePath';

type Props = {
  session: Session;
  catalog?: Catalog;
  workspace: string;
  railView: RailView;
  setRailView: (view: RailView) => void;
  source: HistorySource;
  setSource: (source: HistorySource) => void;
  rows: Job[];
  currentJob?: Job;
  activeNative?: Conversation;
  lookup: string;
  setLookup: (value: string) => void;
  onLookupSubmit: () => void;
  refreshSignal: number;
  onRefreshAll: () => void;
  onSelectJob: (job: Job) => void;
  onSelectNative: (conv: Conversation) => void;
  guard?: () => () => boolean;
};

export function ConversationRail({
  session,
  catalog,
  workspace,
  railView,
  setRailView,
  source,
  setSource,
  rows,
  currentJob,
  activeNative,
  lookup,
  setLookup,
  onLookupSubmit,
  refreshSignal,
  onRefreshAll,
  onSelectJob,
  onSelectNative,
  guard,
}: Props) {
  const { remote, target, available, toast } = session;
  const nativeList = useMemo(() => installedNativeSources(catalog), [catalog]);
  const allSources = useMemo<HistorySource[]>(() => ['hub', ...nativeList], [nativeList]);
  const activeSource: HistorySource = source === 'hub' || nativeList.includes(source) ? source : 'hub';

  const [items, setItems] = useState<Conversation[]>([]);
  const [cursor, setCursor] = useState<string | undefined>();
  const [loading, setLoading] = useState(false);
  const [loadingMore, setLoadingMore] = useState(false);
  const [error, setError] = useState('');
  const [debouncedQuery, setDebouncedQuery] = useState('');
  const [manualTick, setManualTick] = useState(0);

  const seqRef = useRef({ value: 0 });
  const manualRefreshRef = useRef(false);
  const lastHubFingerprint = useRef('');

  useEffect(() => {
    if (source !== activeSource) setSource(activeSource);
  }, [source, activeSource, setSource]);

  useEffect(() => {
    if (railView !== 'conversations') {
      setDebouncedQuery('');
      return;
    }
    const trimmed = lookup.trim();
    if (!trimmed) {
      setDebouncedQuery('');
      return;
    }
    const timer = window.setTimeout(() => setDebouncedQuery(trimmed), 260);
    return () => window.clearTimeout(timer);
  }, [lookup, railView]);

  const fetchList = useCallback(
    async (opts: { query: string; nextCursor?: string; refresh?: boolean; silent?: boolean }) => {
      if (!available || !workspace) return;
      const seq = ++seqRef.current.value;
      const append = Boolean(opts.nextCursor);
      if (append) setLoadingMore(true);
      else {
        setLoadingMore(false);
        if (!opts.silent) setLoading(true);
      }
      if (!opts.silent) setError('');
      try {
        const res = await remote.peer<ConversationList>(target, 'conversation.list', {
          workspace,
          source: activeSource,
          ...(opts.query ? { query: opts.query } : {}),
          ...(opts.nextCursor ? { cursor: opts.nextCursor } : {}),
          ...(opts.refresh ? { refresh: true } : {}),
        });
        if (seq !== seqRef.current.value) return;
        const nextItems = res.items ?? [];
        setCursor(res.cursor);
        setError('');
        setItems((prev) => {
          if (!append) return nextItems;
          const seen = new Set(prev.map((item) => item.id));
          return [...prev, ...nextItems.filter((item) => !seen.has(item.id))];
        });
      } catch (err) {
        if (seq !== seqRef.current.value) return;
        if (!opts.silent) {
          setError(message(err));
          if (!append) {
            setItems([]);
            setCursor(undefined);
          }
        }
      } finally {
        if (seq === seqRef.current.value) {
          setLoading(false);
          setLoadingMore(false);
        }
      }
    },
    [available, workspace, remote, target, activeSource],
  );

  // Fetch when workspace, source, search query, view, or manual refresh changes.
  // Never polls native sources.
  useEffect(() => {
    if (!available || railView !== 'conversations' || !workspace) {
      setLoading(false);
      setLoadingMore(false);
      return;
    }
    const counter = seqRef.current;
    const isManual = manualRefreshRef.current;
    manualRefreshRef.current = false;
    setItems([]);
    setCursor(undefined);
    setError('');
    setLoadingMore(false);
    void fetchList({ query: debouncedQuery, refresh: isManual });
    return () => {
      counter.value++;
    };
  }, [available, railView, workspace, activeSource, debouncedQuery, manualTick, fetchList]);

  // Keep Hub conversations synced when jobs are created/updated in the current workspace.
  // Strictly scoped to source === 'hub'; native sources are never polled or auto-refreshed.
  const hubFingerprint = useMemo(() => {
    if (activeSource !== 'hub' || railView !== 'conversations') return '';
    const head = rows
      .filter((r) => r.kind === 'agent')
      .slice(0, 12)
      .map((r) => `${r.id}:${r.state}:${r.approval_id ?? ''}:${r.ended ?? ''}`)
      .join('|');
    return `${workspace}#${refreshSignal}#${currentJob?.id ?? ''}#${head}`;
  }, [activeSource, railView, rows, workspace, refreshSignal, currentJob?.id]);

  useEffect(() => {
    if (!available || railView !== 'conversations' || activeSource !== 'hub' || !workspace) return;
    if (debouncedQuery) return;
    if (!hubFingerprint) return;
    if (!lastHubFingerprint.current) {
      lastHubFingerprint.current = hubFingerprint;
      return;
    }
    if (lastHubFingerprint.current === hubFingerprint) return;
    lastHubFingerprint.current = hubFingerprint;
    void fetchList({ query: '', silent: true });
  }, [available, railView, activeSource, workspace, debouncedQuery, hubFingerprint, fetchList]);

  // Reset fingerprint baseline when switching workspace or source.
  useEffect(() => {
    lastHubFingerprint.current = '';
  }, [workspace, activeSource]);

  const liveJobMap = useMemo(() => {
    const map = new Map<string, Job>();
    for (const row of rows) map.set(row.id, row);
    if (currentJob) map.set(currentJob.id, currentJob);
    return map;
  }, [rows, currentJob]);

  const taskRows = useMemo(
    () => rows.map((row) => (currentJob?.id === row.id ? currentJob : row)),
    [rows, currentJob],
  );

  async function openHubConversation(conv: Conversation, resolvedJob?: Job) {
    if (resolvedJob) {
      onSelectJob(resolvedJob);
      return;
    }
    if (!available) return;
    const current = guard?.();
    try {
      const found = await remote.peer<Job | null>(target, 'workspace.item', {
        id: conv.id,
        tab: 'agent',
      });
      if (current && !current()) return;
      if (found) onSelectJob(found);
      else toast('当前设备未找到这个任务');
    } catch (err) {
      if (!current || current()) toast(message(err));
    }
  }

  function handleFormSubmit() {
    const trimmed = lookup.trim();
    if (railView === 'tasks') {
      onLookupSubmit();
      return;
    }
    if (activeSource === 'hub' && /^[a-f0-9]{32}$/.test(trimmed)) {
      onLookupSubmit();
      return;
    }
    if (trimmed === debouncedQuery) {
      void fetchList({ query: trimmed, refresh: true });
    } else {
      setDebouncedQuery(trimmed);
    }
  }

  function triggerManualRefresh() {
    manualRefreshRef.current = true;
    setManualTick((n) => n + 1);
  }

  function handleRefreshClick() {
    onRefreshAll();
    if (railView === 'conversations') triggerManualRefresh();
  }

  return (
    <>
      <div className="flex items-center justify-between gap-1.5 px-3 pt-2.5 pb-1.5">
        <div role="tablist" aria-label="历史视图" className="inline-flex rounded-lg bg-muted/80 p-0.5">
          <button
            type="button"
            role="tab"
            data-history-mode="conversations"
            aria-selected={railView === 'conversations'}
            onClick={() => setRailView('conversations')}
            className={cn(
              'rounded-md px-2.5 py-0.5 text-[11px] font-medium transition-colors outline-none focus-visible:ring-2 focus-visible:ring-ring',
              railView === 'conversations'
                ? 'bg-background text-foreground shadow-2xs'
                : 'text-muted-foreground hover:text-foreground',
            )}
          >
            会话
          </button>
          <button
            type="button"
            role="tab"
            data-history-mode="tasks"
            aria-selected={railView === 'tasks'}
            onClick={() => setRailView('tasks')}
            className={cn(
              'rounded-md px-2.5 py-0.5 text-[11px] font-medium transition-colors outline-none focus-visible:ring-2 focus-visible:ring-ring',
              railView === 'tasks'
                ? 'bg-background text-foreground shadow-2xs'
                : 'text-muted-foreground hover:text-foreground',
            )}
          >
            任务
          </button>
        </div>

        <Button
          id="refresh"
          size="xs"
          variant="ghost"
          className="h-6 gap-1 px-1.5 text-[11px] text-muted-foreground hover:text-foreground"
          aria-label="刷新设备和历史"
          onClick={handleRefreshClick}
        >
          <RefreshCw className={cn('size-3', loading && 'motion-safe:animate-spin')} />
          刷新
        </Button>
      </div>

      {railView === 'conversations' && (
        <div
          data-history-sources="true"
          role="group"
          aria-label="会话来源"
          className="flex flex-wrap items-center gap-1 px-3 pb-1.5"
        >
          {allSources.map((src) => {
            const selected = activeSource === src;
            return (
              <button
                key={src}
                type="button"
                data-source={src}
                aria-pressed={selected}
                aria-label={`查看 ${sourceLabel(src)} 会话`}
                onClick={() => setSource(src)}
                className={cn(
                  'inline-flex h-6 max-w-full items-center gap-1 rounded-full border px-2 text-[11px] font-medium transition-colors outline-none focus-visible:ring-2 focus-visible:ring-ring',
                  selected
                    ? 'border-border bg-background text-foreground shadow-2xs'
                    : 'border-transparent bg-transparent text-muted-foreground hover:bg-background/70 hover:text-foreground',
                )}
              >
                {src === 'hub' ? (
                  <Bot className="size-3 shrink-0 text-accent-foreground" aria-hidden="true" />
                ) : (
                  <HarnessIcon agent={src} className="size-3" />
                )}
                <span className="truncate">{shortSourceLabel(src)}</span>
              </button>
            );
          })}
        </div>
      )}

      <div className="flex items-center gap-1 px-3 pb-2">
        <form
          id="lookup"
          className="min-w-0 flex-1"
          onSubmit={(e) => {
            e.preventDefault();
            handleFormSubmit();
          }}
        >
          <InputGroup className="h-8 rounded-lg border-border/70 bg-background/80">
            <InputGroupInput
              id="jobID"
              data-conversation-search={railView === 'conversations' ? 'true' : undefined}
              aria-label={railView === 'conversations' ? '搜索会话或任务 ID' : '任务 ID'}
              placeholder={railView === 'conversations' ? '搜索会话或粘贴 ID' : '粘贴完整任务 ID'}
              maxLength={railView === 'conversations' ? 120 : 32}
              required={railView === 'tasks'}
              className="text-xs"
              value={lookup}
              onChange={(e) => setLookup(e.target.value)}
            />
            <InputGroupAddon align="inline-end">
              <InputGroupButton
                type="submit"
                aria-label={railView === 'conversations' ? '搜索会话或查找任务' : '查找任务'}
                size="icon-xs"
                disabled={!available}
              >
                <Search />
              </InputGroupButton>
            </InputGroupAddon>
          </InputGroup>
        </form>
        {railView === 'conversations' && lookup && (
          <Button
            type="button"
            variant="ghost"
            size="icon-xs"
            aria-label="清空搜索"
            onClick={() => setLookup('')}
            className="size-8 shrink-0 text-muted-foreground"
          >
            <X className="size-3.5" aria-hidden="true" />
          </Button>
        )}
      </div>

      <ScrollArea
        id="history"
        className="min-h-0 flex-1 [&_[data-slot=scroll-area-viewport]>div]:!block"
      >
        <div className="flex flex-col gap-0.5 px-2.5 py-1">
          {railView === 'conversations' ? (
            <>
              {loading && !items.length && (
                <div
                  role="status"
                  className="flex items-center justify-center gap-2 py-8 text-xs text-muted-foreground"
                >
                  <LoaderCircle className="size-3.5 motion-safe:animate-spin" aria-hidden="true" />
                  <span>正在加载 {sourceLabel(activeSource)} 会话…</span>
                </div>
              )}

              {!loading && error && (
                <div
                  role="alert"
                  data-conversation-error="true"
                  className="flex flex-col items-start gap-2 rounded-xl border border-destructive/25 bg-background/90 p-3 text-xs"
                >
                  <div className="flex items-center gap-1.5 font-medium text-destructive">
                    <AlertCircle className="size-3.5 shrink-0" aria-hidden="true" />
                    <span>{sourceLabel(activeSource)} 来源暂不可用</span>
                  </div>
                  <p className="wrap-anywhere text-muted-foreground">{error}</p>
                  <Button
                    type="button"
                    variant="outline"
                    size="xs"
                    data-conversation-retry="true"
                    aria-label="重试加载会话列表"
                    disabled={!available}
                    onClick={() => triggerManualRefresh()}
                    className="h-7 gap-1 px-2.5 text-xs"
                  >
                    <RefreshCw className="size-3" aria-hidden="true" />
                    重试
                  </Button>
                </div>
              )}

              {!loading && !error && !items.length && (
                <p className="py-8 text-center text-xs text-muted-foreground">
                  {debouncedQuery
                    ? `未找到包含「${debouncedQuery}」的会话`
                    : `当前工作区还没有 ${sourceLabel(activeSource)} 会话`}
                </p>
              )}

              {items.map((conv) => {
                const isHub = conv.source === 'hub';
                const liveJob = isHub
                  ? conv.job
                    ? (liveJobMap.get(conv.job.id) ?? conv.job)
                    : liveJobMap.get(conv.id)
                  : undefined;
                const buttonId = isHub ? (liveJob?.id ?? conv.id) : conv.id;
                const isCurrent = isHub
                  ? Boolean(
                      currentJob &&
                      (!currentJob.workspace || currentJob.workspace === conv.workspace) &&
                      (currentJob.id === liveJob?.id || currentJob.id === conv.id),
                    )
                  : activeNative?.workspace === conv.workspace &&
                    activeNative?.source === conv.source &&
                    activeNative?.id === conv.id;
                const updatedText = formatUnixTime(conv.updated);
                const modelInfo = liveJob
                  ? settingsText(liveJob, true)
                  : [conv.model, conv.effort].filter(Boolean).join(' · ');

                return (
                  <Button
                    type="button"
                    variant="ghost"
                    key={`${conv.source}:${conv.id}`}
                    data-id={buttonId}
                    data-conversation-id={conv.id}
                    data-history-source={conv.source}
                    aria-current={isCurrent ? 'true' : undefined}
                    className="h-auto w-full flex-col items-start gap-1 rounded-lg px-2.5 py-2 text-left hover:bg-background/60 aria-current:bg-background aria-current:shadow-2xs aria-current:ring-1 aria-current:ring-border/60"
                    onClick={() => {
                      if (isHub) void openHubConversation(conv, liveJob);
                      else onSelectNative(conv);
                    }}
                  >
                    <span className="flex w-full min-w-0 items-center gap-1.5 font-medium">
                      <HarnessIcon agent={conv.agent || conv.source} className="size-3.5" />
                      <span className="min-w-0 flex-1 truncate text-[13px]">
                        {conv.title || conv.id}
                      </span>
                      {isHub && liveJob?.remote_target && (
                        <span className="shrink-0 rounded-full border border-accent-foreground/25 bg-secondary/70 px-1.5 py-0.5 text-[10px] leading-none font-medium text-accent-foreground">
                          → {liveJob.remote_target.target}
                        </span>
                      )}
                      {conv.turns != null && conv.turns > 1 && (
                        <span className="shrink-0 rounded-full bg-secondary/85 px-1.5 py-0.5 text-[10px] leading-none font-medium text-accent-foreground tabular-nums">
                          {conv.turns} 轮
                        </span>
                      )}
                    </span>
                    <span className="flex w-full min-w-0 items-center gap-1.5 text-[11px] text-muted-foreground">
                      {isHub && liveJob && (
                        <span
                          aria-hidden="true"
                          className={cn(
                            'size-2 shrink-0 rounded-full bg-muted-foreground/50',
                            liveJob.state === 'running' && 'bg-primary',
                            liveJob.approval_id && 'bg-amber-600',
                            (liveJob.state === 'queued' || liveJob.state === 'stopping') &&
                              'bg-amber-600',
                            (liveJob.state === 'failed' || liveJob.state === 'interrupted') &&
                              'bg-destructive',
                          )}
                        />
                      )}
                      <span className="min-w-0 flex-1 truncate">
                        {isHub
                          ? harnessName(conv.agent || liveJob?.agent || 'agent') +
                            (liveJob
                              ? ' · ' + (liveJob.approval_id ? '等待审批' : labels[liveJob.state])
                              : '')
                          : harnessName(conv.source)}
                      </span>
                      {updatedText ? (
                        <span className="ml-auto shrink-0 tabular-nums">{updatedText}</span>
                      ) : (
                        <code className="ml-auto shrink-0 font-mono text-[10px]">
                          {buttonId.slice(0, 7)}
                        </code>
                      )}
                    </span>
                    {modelInfo && (
                      <ModelLabel
                        className="w-full text-left text-[11px] text-accent-foreground"
                        title={liveJob ? settingsText(liveJob) : modelInfo}
                      >
                        {modelInfo}
                      </ModelLabel>
                    )}
                  </Button>
                );
              })}

              {cursor && !error && (
                <div className="pt-1 pb-2">
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    data-conversation-more="true"
                    aria-label="加载更多会话"
                    disabled={loadingMore || !available}
                    onClick={() => void fetchList({ query: debouncedQuery, nextCursor: cursor })}
                    className="h-8 w-full rounded-xl text-xs"
                  >
                    {loadingMore && (
                      <LoaderCircle className="size-3.5 motion-safe:animate-spin" aria-hidden="true" />
                    )}
                    {loadingMore ? '加载中…' : '加载更多会话'}
                  </Button>
                </div>
              )}
            </>
          ) : (
            <>
              {!taskRows.length && (
                <p className="py-8 text-center text-sm text-muted-foreground">当前工作区还没有任务</p>
              )}
              {taskRows.map((row) => {
                const isCommand = row.kind === 'terminal' && !row.interactive;
                return (
                  <Button
                    type="button"
                    variant="ghost"
                    key={row.id}
                    data-id={row.id}
                    aria-current={currentJob?.id === row.id ? 'true' : undefined}
                    className="h-auto w-full flex-col items-start gap-1 rounded-lg px-2.5 py-2 text-left hover:bg-background/60 aria-current:bg-background aria-current:shadow-2xs aria-current:ring-1 aria-current:ring-border/60"
                    onClick={() => onSelectJob(row)}
                  >
                    <span className="flex w-full items-center gap-1.5 text-[13px] font-medium">
                      {isCommand && (
                        <SquareTerminal className="size-3.5 shrink-0 text-muted-foreground" />
                      )}
                      <span className={cn('truncate', isCommand && 'font-mono text-[13px]')}>
                        {row.title}
                      </span>
                      {row.remote_target && (
                        <span className="ml-auto shrink-0 rounded-full border border-accent-foreground/25 bg-secondary/70 px-1.5 py-0.5 text-[10px] leading-none font-medium text-accent-foreground">
                          → {row.remote_target.target}
                        </span>
                      )}
                    </span>
                    <span className="flex w-full items-center gap-1.5 text-xs text-muted-foreground">
                      <span
                        aria-hidden="true"
                        className={cn(
                          'size-2 shrink-0 rounded-full bg-muted-foreground/50',
                          row.state === 'running' && 'bg-primary',
                          row.approval_id && 'bg-amber-600',
                          (row.state === 'queued' || row.state === 'stopping') && 'bg-amber-600',
                          (row.state === 'failed' || row.state === 'interrupted') && 'bg-destructive',
                        )}
                      />
                      <span className="truncate">
                        {(isCommand ? '命令' : (row.agent ?? '子代理')) +
                          ' · ' +
                          (row.approval_id ? '等待审批' : labels[row.state])}
                      </span>
                      <code className="ml-auto text-[11px]">{row.id.slice(0, 7)}</code>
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
            </>
          )}
        </div>
      </ScrollArea>
    </>
  );
}
