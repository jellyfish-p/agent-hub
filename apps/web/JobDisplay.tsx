import { useEffect, useRef, useState } from 'react';
import { ArrowDown, Bot, Copy, MonitorOff, Plus, Square, Terminal } from 'lucide-react';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Empty, EmptyDescription, EmptyHeader, EmptyMedia, EmptyTitle } from '@/components/ui/empty';
import { cn } from '@/lib/utils';
import {
  labels,
  live,
  message,
  settingsText,
  type Job,
  type JobPage,
  type Session,
  type Tab,
} from './types';
import { watch } from './watch';

type Props = {
  session: Session;
  job?: Job;
  tab: Tab;
  onChange: (job: Job) => void;
  fresh: () => void;
};

function atEnd(output: HTMLElement) {
  return output.scrollHeight - output.scrollTop - output.clientHeight < 40;
}

export function JobDisplay({ session, job, tab, onChange, fresh }: Props) {
  const { remote, target, available, toast } = session;
  const output = useRef<HTMLPreElement>(null);
  const [showTail, setShowTail] = useState(false);
  const [stopping, setStopping] = useState(false);
  const [refresh, setRefresh] = useState(0);
  const offset = useRef(0);
  const id = job?.id;

  useEffect(() => {
    if (!available || !id || tab === 'files') return;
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
      if (!offset.current) node.textContent = '';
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
      if (!live(current)) return;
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

  if (!job) {
    const Icon = !available ? MonitorOff : tab === 'agent' ? Bot : Terminal;
    return (
      <>
        <h2 id="jobTitle" className="text-lg font-semibold sm:text-xl">
          {tab === 'agent' ? '新任务' : '新终端'}
        </h2>
        <Empty id="blank" className="flex-auto px-0 py-4">
          <EmptyHeader className="w-full max-w-sm">
            <EmptyMedia
              variant="icon"
              className="mb-2 size-12 bg-highlight text-primary sm:size-14 [@media(max-height:680px)]:hidden"
            >
              <Icon className="size-7" aria-hidden="true" />
            </EmptyMedia>
            <EmptyTitle id="blankTitle" className="max-w-full text-xl font-semibold wrap-anywhere">
              {!available
                ? '目标电脑离线'
                : tab === 'agent'
                  ? '交给 ' + target + ' 处理'
                  : '在 ' + target + ' 上运行命令'}
            </EmptyTitle>
            <EmptyDescription id="hint" className="text-balance">
              {!available
                ? '启动电脑客户端后会自动连接。'
                : tab === 'agent'
                  ? '选择模型和思考强度，添加参考文件或直接输入任务。'
                  : '后台进程可独立运行。从任务历史中选择终端，随时查看输出。'}
            </EmptyDescription>
          </EmptyHeader>
        </Empty>
      </>
    );
  }
  const state = job.streaming && job.state === 'running' ? '实时输出' : labels[job.state];
  return (
    <>
      <div className="flex items-center gap-2">
        <h2
          id="jobTitle"
          className="line-clamp-2 min-w-0 flex-1 text-base font-semibold wrap-anywhere sm:text-xl"
          title={job.title}
        >
          {job.title}
        </h2>
        <Button
          id="stop"
          variant="destructive"
          hidden={!live(job)}
          disabled={stopping || !available || job.state === 'stopping'}
          onClick={stop}
        >
          <Square aria-hidden="true" />
          停止
        </Button>
        <Button id="fresh" variant="outline" onClick={fresh}>
          <Plus aria-hidden="true" />
          新任务
        </Button>
      </div>
      <div
        id="jobMeta"
        className="flex flex-wrap items-center gap-x-2 gap-y-1 text-xs wrap-anywhere text-muted-foreground"
      >
        <Badge variant={job.state === 'failed' ? 'destructive' : 'secondary'}>{state}</Badge>
        <span>{job.agent || '终端'}</span>
        <code>{job.id.slice(0, 10)}</code>
        {job.pid && <span>PID {job.pid}</span>}
        <Button
          size="xs"
          variant="ghost"
          title={job.id}
          onClick={() =>
            navigator.clipboard
              .writeText(job.id)
              .then(() => toast('已复制完整 ID'))
              .catch((e) => toast(message(e)))
          }
        >
          <Copy aria-hidden="true" />
          复制 ID
        </Button>
        {job.kind === 'agent' && (
          <span className="line-clamp-2 basis-full text-primary" title={settingsText(job)}>
            {settingsText(job)}
          </span>
        )}
      </div>
      <div id="stream" className="relative my-1 min-h-24 flex-auto sm:my-2">
        <pre
          ref={output}
          id="output"
          className={cn(
            'absolute inset-0 overflow-auto overscroll-contain whitespace-pre-wrap wrap-anywhere focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-ring',
            job.kind === 'terminal'
              ? 'rounded-xl bg-primary p-4 font-mono text-sm leading-6 text-primary-foreground sm:p-5'
              : 'py-2 font-sans text-sm leading-relaxed sm:text-base sm:leading-7',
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
          className="absolute bottom-2 left-1/2 -translate-x-1/2 shadow-md"
          hidden={!showTail}
          onClick={() => {
            if (output.current) output.current.scrollTop = output.current.scrollHeight;
            setShowTail(false);
          }}
        >
          回到最新
          <ArrowDown aria-hidden="true" />
        </Button>
      </div>
    </>
  );
}
