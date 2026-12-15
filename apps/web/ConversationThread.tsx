import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import {
  ChevronDown,
  ChevronRight,
  ChevronUp,
  LoaderCircle,
  MessageSquareText,
  RefreshCw,
  Scissors,
  UserRound,
} from 'lucide-react';
import { Button } from '@/components/ui/button';
import { cn } from '@/lib/utils';
import { HarnessIcon } from './HarnessSelect';
import { harnessName } from './harnesses';
import { message, type ConversationPage, type HistoryMessage, type Job, type Session } from './types';
import { formatMessageTime } from './workspacePath';

export function MessageItem({
  msg,
  agent,
  compact = false,
}: {
  msg: HistoryMessage;
  agent: string;
  compact?: boolean;
}) {
  const isUser = msg.role === 'user';
  const time = formatMessageTime(msg.started);
  const label = isUser ? '我' : harnessName(agent);

  return (
    <article
      data-message-role={msg.role}
      data-message-job={msg.job_id || undefined}
      className={cn('flex min-w-0 flex-col gap-1', isUser ? 'items-end' : 'items-start')}
    >
      <div
        className={cn(
          'min-w-0 max-w-full rounded-2xl border text-foreground sm:max-w-[92%]',
          compact
            ? 'px-2.5 py-1.5 text-[13px] leading-snug'
            : 'px-2.5 py-1.5 text-[13px] leading-snug sm:px-3.5 sm:py-2 sm:text-sm sm:leading-relaxed',
          isUser
            ? 'border-border/80 bg-secondary/70'
            : 'border-border/75 bg-background shadow-[0_1px_2px_rgba(19,47,40,0.04)]',
        )}
      >
        <div
          className={cn(
            'flex min-w-0 items-center gap-1.5 text-[11px] text-muted-foreground',
            compact ? 'mb-0.5' : 'mb-0.5 sm:mb-1',
          )}
        >
          {isUser ? (
            <UserRound className="size-3 shrink-0" aria-hidden="true" />
          ) : (
            <HarnessIcon agent={agent} className="size-3.5" />
          )}
          <span className="truncate font-medium text-foreground/80">{label}</span>
          {msg.job_id && (
            <code className="shrink-0 font-mono text-[10px] text-muted-foreground/80">
              {msg.job_id.slice(0, 7)}
            </code>
          )}
          {time && <span className="ml-auto shrink-0 tabular-nums">{time}</span>}
        </div>
        {/* Strictly plain text to prevent XSS. */}
        <div className="whitespace-pre-wrap wrap-anywhere text-foreground">{msg.text}</div>
      </div>
    </article>
  );
}

type HubContextProps = {
  session: Session;
  enabled: boolean;
  workspace: string;
  job: Job;
};

/**
 * Displays prior turns (and the current turn's user prompt) for a Hub job
 * using `conversation.read({ workspace, source: 'hub', id: job.id })`.
 * Never writes history into #output and excludes the current turn's assistant
 * reply (`role === 'assistant' && job_id === job.id`) to prevent duplication.
 */
export function HubConversationContext({ session, enabled, workspace, job }: HubContextProps) {
  const { remote, target, available } = session;
  const [messages, setMessages] = useState<HistoryMessage[]>([]);
  const [cursor, setCursor] = useState<string | undefined>();
  const [truncated, setTruncated] = useState(false);
  const [loading, setLoading] = useState(false);
  const [loadingMore, setLoadingMore] = useState(false);
  const [error, setError] = useState('');
  const [expanded, setExpanded] = useState(true);
  const [promptExpanded, setPromptExpanded] = useState(false);
  const [retryCount, setRetryCount] = useState(0);

  const listRef = useRef<HTMLDivElement>(null);
  const prependAnchor = useRef<{ height: number; top: number } | null>(null);
  const initialScrolled = useRef(false);
  const seqRef = useRef({ value: 0 });
  const lastIdentityRef = useRef<string | null>(null);

  const jobId = job.id;
  const jobKind = job.kind;
  const steerCount = job.steer_count ?? 0;
  const agent = job.agent || 'codex';
  const active = enabled && available && jobKind === 'agent' && !!workspace;
  const identityKey = `${target}\0${workspace}\0${jobId}`;

  useEffect(() => {
    const identityChanged = lastIdentityRef.current !== identityKey;
    if (!active) {
      lastIdentityRef.current = null;
      setMessages([]);
      setCursor(undefined);
      setTruncated(false);
      setError('');
      setPromptExpanded(false);
      setLoading(false);
      setLoadingMore(false);
      initialScrolled.current = false;
      return;
    }
    lastIdentityRef.current = identityKey;
    if (identityChanged) {
      setMessages([]);
      setCursor(undefined);
      setTruncated(false);
      setError('');
      setPromptExpanded(false);
      setLoading(true);
    }
    setLoadingMore(false);
    initialScrolled.current = false;

    const counter = seqRef.current;
    const seq = ++counter.value;
    void remote
      .peer<ConversationPage>(target, 'conversation.read', {
        workspace,
        source: 'hub',
        id: jobId,
      })
      .then((page) => {
        if (seq !== counter.value) return;
        setMessages(page.messages ?? []);
        setCursor(page.cursor);
        setTruncated(Boolean(page.truncated));
        setError('');
      })
      .catch((err) => {
        if (seq !== counter.value) return;
        setError(message(err));
      })
      .finally(() => {
        if (seq === counter.value) setLoading(false);
      });

    return () => {
      counter.value++;
    };
  }, [active, remote, target, workspace, jobId, identityKey, steerCount, retryCount]);

  useLayoutEffect(() => {
    const el = listRef.current;
    if (!el) return;
    if (prependAnchor.current) {
      const { height, top } = prependAnchor.current;
      prependAnchor.current = null;
      el.scrollTop = top + (el.scrollHeight - height);
      return;
    }
    if (!initialScrolled.current && messages.length > 0 && expanded) {
      el.scrollTop = el.scrollHeight;
      initialScrolled.current = true;
    }
  }, [messages, expanded]);

  async function loadEarlier() {
    if (!active || !cursor || loadingMore) return;
    const counter = seqRef.current;
    const seq = counter.value;
    const el = listRef.current;
    prependAnchor.current = el ? { height: el.scrollHeight, top: el.scrollTop } : null;
    setLoadingMore(true);
    setError('');
    try {
      const page = await remote.peer<ConversationPage>(target, 'conversation.read', {
        workspace,
        source: 'hub',
        id: jobId,
        cursor,
      });
      if (seq !== counter.value) return;
      setMessages((prev) => [...(page.messages ?? []), ...prev]);
      setCursor(page.cursor);
      if (page.truncated) setTruncated(true);
    } catch (err) {
      if (seq !== counter.value) return;
      prependAnchor.current = null;
      setError(message(err));
    } finally {
      if (seq === counter.value) setLoadingMore(false);
    }
  }

  if (!enabled || job.kind !== 'agent') return null;

  // Exclude the current turn's assistant reply so it never duplicates #output.
  const visible = messages.filter((item) => !(item.role === 'assistant' && item.job_id === jobId));
  const earlier = visible.filter((item) => item.job_id !== jobId);
  const currentPrompts = visible.filter((item) => item.job_id === jobId && item.role === 'user');
  const hasMultiTurn = earlier.length > 0 || Boolean(cursor);
  const hasSteers = currentPrompts.length > 1;
  const showThread = hasMultiTurn || hasSteers;

  if (error && !visible.length) {
    return (
      <div
        role="status"
        data-hub-history-error="true"
        className="flex min-w-0 items-center justify-between gap-2 rounded-xl border border-border/80 bg-muted/40 px-3 py-1.5 text-xs text-muted-foreground"
      >
        <span className="min-w-0 truncate">对话上下文加载失败：{error}</span>
        <Button
          type="button"
          variant="ghost"
          size="xs"
          data-hub-history-retry="true"
          aria-label="重试加载对话上下文"
          onClick={() => {
            setError('');
            setLoading(true);
            setRetryCount((n) => n + 1);
          }}
          className="h-6 shrink-0 gap-1 px-2 text-xs"
        >
          <RefreshCw className="size-3" aria-hidden="true" />
          重试
        </Button>
      </div>
    );
  }

  if (loading && !visible.length) return null;

  if (!showThread) {
    const promptText = currentPrompts[0]?.text?.trim();
    if (!promptText || promptText === job.title.trim()) return null;
    return (
      <div
        data-hub-current-prompt="true"
        className="min-w-0 rounded-xl border border-border/75 bg-secondary/45 px-3 py-1.5 text-xs"
      >
        <button
          type="button"
          aria-expanded={promptExpanded}
          aria-label={promptExpanded ? '收起本轮提问' : '展开本轮提问'}
          onClick={() => setPromptExpanded((v) => !v)}
          className="flex w-full min-w-0 items-start gap-2 text-left outline-none focus-visible:ring-2 focus-visible:ring-ring"
        >
          <span className="mt-0.5 shrink-0 font-medium text-accent-foreground">本轮提问</span>
          <span
            className={cn(
              'min-w-0 flex-1 text-foreground/90',
              promptExpanded ? 'whitespace-pre-wrap wrap-anywhere' : 'truncate',
            )}
          >
            {promptText}
          </span>
          {promptExpanded ? (
            <ChevronUp className="mt-0.5 size-3.5 shrink-0 text-muted-foreground" aria-hidden="true" />
          ) : (
            <ChevronDown className="mt-0.5 size-3.5 shrink-0 text-muted-foreground" aria-hidden="true" />
          )}
        </button>
      </div>
    );
  }

  const countLabel = hasMultiTurn
    ? `${earlier.length || visible.length} 条${cursor ? '+' : ''}`
    : `${currentPrompts.length} 条`;

  return (
    <section
      data-hub-thread="true"
      aria-label="历史对话上下文"
      className="flex min-w-0 flex-col overflow-hidden rounded-2xl border border-border/85 bg-sidebar/40"
    >
      <div className="flex min-w-0 items-center gap-2 px-3 py-1.5">
        <button
          type="button"
          data-toggle-hub-thread="true"
          aria-expanded={expanded}
          aria-label={expanded ? '收起历史对话上下文' : '展开历史对话上下文'}
          onClick={() => setExpanded((v) => !v)}
          className="flex min-w-0 flex-1 items-center gap-1.5 text-left text-xs font-medium text-foreground outline-none focus-visible:ring-2 focus-visible:ring-ring"
        >
          {expanded ? (
            <ChevronDown className="size-3.5 shrink-0 text-muted-foreground" aria-hidden="true" />
          ) : (
            <ChevronRight className="size-3.5 shrink-0 text-muted-foreground" aria-hidden="true" />
          )}
          <MessageSquareText className="size-3.5 shrink-0 text-accent-foreground" aria-hidden="true" />
          <span className="truncate">会话历史</span>
          <span className="shrink-0 rounded-full bg-background/85 px-1.5 py-0.5 text-[11px] font-normal text-muted-foreground ring-1 ring-border/70 tabular-nums">
            {countLabel}
          </span>
        </button>
        {truncated && (
          <span
            data-conversation-truncated="true"
            className="inline-flex shrink-0 items-center gap-1 text-[11px] text-muted-foreground"
            title="部分过长历史内容已截断"
          >
            <Scissors className="size-3" aria-hidden="true" />
            <span className="hidden sm:inline">部分已截断</span>
          </span>
        )}
      </div>
      {expanded && (
        <div
          ref={listRef}
          className="flex max-h-[min(12.5rem,24dvh)] min-h-0 flex-col gap-1.5 overflow-y-auto overscroll-contain border-t border-border/70 px-2.5 py-2 [@media(max-height:680px)]:max-h-[16dvh]"
        >
          {cursor && (
            <div className="flex justify-center">
              <Button
                type="button"
                variant="outline"
                size="xs"
                data-load-earlier="true"
                aria-label="加载更早消息"
                disabled={loadingMore}
                onClick={() => void loadEarlier()}
                className="h-7 rounded-full px-3 text-xs"
              >
                {loadingMore && (
                  <LoaderCircle className="size-3 motion-safe:animate-spin" aria-hidden="true" />
                )}
                {loadingMore ? '加载中…' : '加载更早消息'}
              </Button>
            </div>
          )}
          {error && (
            <p role="alert" className="text-center text-xs wrap-anywhere text-destructive">
              {error}
            </p>
          )}
          {earlier.map((msg, idx) => (
            <MessageItem
              key={`${msg.job_id ?? 'h'}-${msg.role}-${msg.started ?? idx}-${idx}`}
              msg={msg}
              agent={agent}
              compact
            />
          ))}
          {currentPrompts.length > 0 && (
            <>
              {earlier.length > 0 && (
                <div className="flex items-center gap-2 pt-0.5 text-[11px] text-muted-foreground">
                  <span className="h-px flex-1 bg-border/80" />
                  <span>当前轮次</span>
                  <span className="h-px flex-1 bg-border/80" />
                </div>
              )}
              {currentPrompts.map((msg, idx) => (
                <MessageItem key={`cur-${msg.job_id ?? jobId}-${idx}`} msg={msg} agent={agent} compact />
              ))}
            </>
          )}
        </div>
      )}
    </section>
  );
}
