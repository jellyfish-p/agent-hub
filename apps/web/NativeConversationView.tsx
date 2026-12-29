import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { AlertCircle, ArrowDown, Copy, LoaderCircle, Plus, RefreshCw, Scissors } from 'lucide-react';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { cn } from '@/lib/utils';
import { MessageItem } from './ConversationThread';
import { HarnessIcon } from './HarnessSelect';
import { harnessName } from './harnesses';
import {
  message,
  type Conversation,
  type ConversationPage,
  type HistoryMessage,
  type Session,
} from './types';
import { basenameOf, formatUnixTime } from './workspacePath';

type Props = {
  session: Session;
  conversation: Conversation;
  defaultProject?: string;
  fresh: () => void;
  onPageMeta: (conv: Conversation, model?: string, effort?: string) => void;
};

function atEnd(el: HTMLElement) {
  return el.scrollHeight - el.scrollTop - el.clientHeight < 40;
}

export function NativeConversationView({
  session,
  conversation,
  defaultProject,
  fresh,
  onPageMeta,
}: Props) {
  const { remote, target, available, toast } = session;
  const [messages, setMessages] = useState<HistoryMessage[]>([]);
  const [cursor, setCursor] = useState<string | undefined>();
  const [truncated, setTruncated] = useState(false);
  const [pageModel, setPageModel] = useState<string | undefined>(conversation.model);
  const [pageEffort, setPageEffort] = useState<string | undefined>(conversation.effort);
  const [loading, setLoading] = useState(false);
  const [loadingMore, setLoadingMore] = useState(false);
  const [error, setError] = useState('');
  const [showTail, setShowTail] = useState(false);
  const [reloadTick, setReloadTick] = useState(0);

  const scrollerRef = useRef<HTMLDivElement>(null);
  const prependAnchor = useRef<{ height: number; top: number } | null>(null);
  const initialScrolled = useRef(false);
  const seqRef = useRef({ value: 0 });
  const onPageMetaRef = useRef(onPageMeta);
  onPageMetaRef.current = onPageMeta;

  const { workspace, source, id } = conversation;

  useEffect(() => {
    setMessages([]);
    setCursor(undefined);
    setTruncated(false);
    setPageModel(conversation.model);
    setPageEffort(conversation.effort);
    setError('');
    setShowTail(false);
    setLoading(false);
    setLoadingMore(false);
    initialScrolled.current = false;

    if (!available) return;
    const counter = seqRef.current;
    const seq = ++counter.value;
    setLoading(true);
    void remote
      .peer<ConversationPage>(target, 'conversation.read', {
        workspace,
        source,
        id,
      })
      .then((page) => {
        if (seq !== counter.value) return;
        setMessages(page.messages ?? []);
        setCursor(page.cursor);
        setTruncated(Boolean(page.truncated));
        if (page.model) setPageModel(page.model);
        if (page.effort) setPageEffort(page.effort);
        onPageMetaRef.current(conversation, page.model, page.effort);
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
  }, [available, remote, target, workspace, source, id, reloadTick, conversation]);

  useLayoutEffect(() => {
    const el = scrollerRef.current;
    if (!el) return;
    if (prependAnchor.current) {
      const { height, top } = prependAnchor.current;
      prependAnchor.current = null;
      el.scrollTop = top + (el.scrollHeight - height);
      setShowTail(!atEnd(el));
      return;
    }
    if (!initialScrolled.current && messages.length > 0) {
      el.scrollTop = el.scrollHeight;
      initialScrolled.current = true;
      setShowTail(false);
    }
  }, [messages]);

  async function loadEarlier() {
    if (!available || !cursor || loadingMore) return;
    const counter = seqRef.current;
    const seq = counter.value;
    const el = scrollerRef.current;
    prependAnchor.current = el ? { height: el.scrollHeight, top: el.scrollTop } : null;
    setLoadingMore(true);
    setError('');
    try {
      const page = await remote.peer<ConversationPage>(target, 'conversation.read', {
        workspace,
        source,
        id,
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

  const displayModel = pageModel || conversation.model;
  const displayEffort = pageEffort || conversation.effort;
  const isNonDefaultWs = !!defaultProject && workspace !== defaultProject;
  const updatedText = formatUnixTime(conversation.updated);

  return (
    <>
      <div className="flex min-w-0 items-center gap-1.5 sm:gap-2">
        <h2
          id="jobTitle"
          data-native-title="true"
          className="line-clamp-2 min-w-0 flex-1 text-[15px] font-semibold tracking-tight wrap-anywhere sm:text-lg"
          title={conversation.title || conversation.id}
        >
          {conversation.title || conversation.id}
        </h2>
        <Button
          type="button"
          variant="outline"
          size="icon-sm"
          data-native-refresh="true"
          aria-label="刷新原生会话"
          title="刷新原生会话"
          disabled={!available || loading}
          onClick={() => setReloadTick((n) => n + 1)}
          className="size-8 shrink-0 rounded-full sm:rounded-lg"
        >
          <RefreshCw
            className={cn('size-3.5', loading && 'motion-safe:animate-spin')}
            aria-hidden="true"
          />
        </Button>
        <Button
          id="fresh"
          size="sm"
          variant="outline"
          onClick={fresh}
          className="h-8 shrink-0 rounded-full px-2.5 text-xs sm:rounded-lg sm:px-3"
        >
          <Plus className="size-3.5" aria-hidden="true" />
          新任务
        </Button>
      </div>

      <div
        data-native-meta="true"
        data-native-source={source}
        data-native-id={id}
        className="flex flex-wrap items-center gap-x-1.5 gap-y-0.5 text-[11px] leading-4 wrap-anywhere text-muted-foreground sm:gap-x-2 sm:gap-y-1 sm:text-xs"
      >
        <Badge variant="secondary" className="h-5 gap-1 rounded-full px-2 text-[11px]">
          <HarnessIcon agent={source} className="size-3.5" />
          <span>原生会话 · {harnessName(source)}</span>
        </Badge>
        <code className="max-w-20 truncate font-mono text-[11px] sm:max-w-none">
          {id.length > 14 ? id.slice(0, 14) + '…' : id}
        </code>
        <Button
          type="button"
          size="xs"
          variant="ghost"
          title={id}
          aria-label="复制原生会话 ID"
          className="h-5 rounded-full px-1.5 text-[11px] text-muted-foreground hover:text-foreground"
          onClick={() =>
            navigator.clipboard
              .writeText(id)
              .then(() => toast('已复制原生会话 ID'))
              .catch((e) => toast(message(e)))
          }
        >
          <Copy className="size-3" aria-hidden="true" />
          复制 ID
        </Button>
        {conversation.turns != null && conversation.turns > 0 && <span>{conversation.turns} 轮</span>}
        {updatedText && <span className="tabular-nums">{updatedText}</span>}
        {isNonDefaultWs && (
          <span className="font-mono text-[11px]" title={workspace}>
            目录 {basenameOf(workspace)}
          </span>
        )}
        {truncated && (
          <span
            data-conversation-truncated="true"
            className="inline-flex items-center gap-1 text-amber-800"
          >
            <Scissors className="size-3" aria-hidden="true" />
            部分过长内容已截断
          </span>
        )}
        {(displayModel || displayEffort) && (
          <span className="basis-full truncate text-foreground/80 sm:basis-auto">
            {[displayModel && '模型 ' + displayModel, displayEffort && '思考强度 ' + displayEffort]
              .filter(Boolean)
              .join(' · ')}
          </span>
        )}
      </div>

      <div data-conversation-thread="native" className="relative my-0.5 min-h-28 flex-auto sm:my-1">
        <div
          ref={scrollerRef}
          role="log"
          aria-label="原生会话历史消息"
          tabIndex={0}
          onScroll={(event) => setShowTail(!atEnd(event.currentTarget))}
          className="absolute inset-0 flex flex-col gap-2 overflow-y-auto overflow-x-hidden overscroll-contain rounded-2xl border border-border/60 bg-muted/20 p-2.5 focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-ring sm:gap-3 sm:p-4"
        >
          {cursor && (
            <div className="flex justify-center pb-1">
              <Button
                type="button"
                variant="outline"
                size="sm"
                data-load-earlier="true"
                aria-label="加载更早消息"
                disabled={loadingMore || !available}
                onClick={() => void loadEarlier()}
                className="h-7 rounded-full px-3 text-xs"
              >
                {loadingMore && (
                  <LoaderCircle className="size-3.5 motion-safe:animate-spin" aria-hidden="true" />
                )}
                {loadingMore ? '加载中…' : '加载更早消息'}
              </Button>
            </div>
          )}

          {loading && !messages.length ? (
            <div
              role="status"
              className="flex flex-1 items-center justify-center gap-2 py-8 text-sm text-muted-foreground"
            >
              <LoaderCircle className="size-4 motion-safe:animate-spin" aria-hidden="true" />
              <span>正在读取原生会话…</span>
            </div>
          ) : error && !messages.length ? (
            <div
              role="alert"
              data-native-error="true"
              className="m-auto flex max-w-sm flex-col items-center gap-2.5 rounded-2xl border border-destructive/25 bg-background p-4 text-center text-sm"
            >
              <AlertCircle className="size-5 text-destructive" aria-hidden="true" />
              <p className="wrap-anywhere text-foreground">读取原生会话失败</p>
              <p className="text-xs wrap-anywhere text-muted-foreground">{error}</p>
              <Button
                type="button"
                variant="outline"
                size="sm"
                data-native-retry="true"
                aria-label="重试读取原生会话"
                disabled={!available}
                onClick={() => setReloadTick((n) => n + 1)}
              >
                <RefreshCw className="size-3.5" aria-hidden="true" />
                重试
              </Button>
            </div>
          ) : !messages.length ? (
            <div className="m-auto py-8 text-center text-sm text-muted-foreground">
              该原生会话暂无可显示的文本消息，可在下方直接发送新消息继续。
            </div>
          ) : (
            <>
              {error && (
                <p role="alert" className="text-center text-xs wrap-anywhere text-destructive">
                  {error}
                </p>
              )}
              {messages.map((msg, idx) => (
                <MessageItem key={`${msg.role}-${msg.started ?? idx}-${idx}`} msg={msg} agent={source} />
              ))}
            </>
          )}
        </div>

        <Button
          type="button"
          size="sm"
          variant="outline"
          className="absolute bottom-2.5 left-1/2 h-8 -translate-x-1/2 rounded-full bg-background/95 px-3 text-xs shadow-md backdrop-blur-sm"
          hidden={!showTail}
          onClick={() => {
            if (scrollerRef.current) scrollerRef.current.scrollTop = scrollerRef.current.scrollHeight;
            setShowTail(false);
          }}
        >
          回到最新
          <ArrowDown className="size-3.5" aria-hidden="true" />
        </Button>
      </div>
    </>
  );
}
