import { lazy, Suspense, useState } from 'react';
import { Copy, Plus, SquareTerminal, X } from 'lucide-react';
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
  AlertDialogTrigger,
} from '@/components/ui/alert-dialog';
import { Button } from '@/components/ui/button';
import { Empty, EmptyDescription, EmptyHeader, EmptyMedia, EmptyTitle } from '@/components/ui/empty';
import { cn } from '@/lib/utils';
import { labels, live, message, type Job, type Session } from './types';
import { basenameOf } from './workspacePath';

const ShellScreen = lazy(() => import('./ShellScreen'));

export function shellState(job: Job) {
  if (job.idle_timeout) return '已自动释放';
  if (job.state === 'done' || job.state === 'stopped') return '已关闭';
  if (job.state === 'queued' || (job.state === 'running' && !job.pid)) return '启动中';
  return labels[job.state];
}

const date = new Intl.DateTimeFormat('zh-CN', {
  month: '2-digit',
  day: '2-digit',
  hour: '2-digit',
  minute: '2-digit',
});
export const shellTime = (job: Job) => date.format(job.started * 1000);

type Props = {
  session: Session;
  displayName: string;
  shell?: Job;
  hasWorkspaceHistory?: boolean;
  workspace?: string;
  defaultProject?: string;
  onChange: (job: Job) => void;
  onOpen: (job: Job) => void;
  guard: () => () => boolean;
};

export function ShellView({
  session,
  displayName,
  shell,
  hasWorkspaceHistory = false,
  workspace,
  defaultProject,
  onChange,
  onOpen,
  guard,
}: Props) {
  const { remote, target, available, toast } = session;
  const [opening, setOpening] = useState(false);
  const [closing, setClosing] = useState(false);
  async function open() {
    if (!available || opening) return;
    const current = guard();
    setOpening(true);
    try {
      const opened = await remote.peer<Job>(target, 'shell.open', {
        cols: 80,
        rows: 24,
        ...(hasWorkspaceHistory && workspace ? { workspace } : {}),
      });
      if (current()) onOpen(opened);
    } catch (error) {
      toast(message(error));
    } finally {
      setOpening(false);
    }
  }

  async function close() {
    if (!shell || !available || closing) return;
    setClosing(true);
    try {
      await remote.peer(target, 'shell.close', { id: shell.id });
    } catch (error) {
      toast(message(error));
    } finally {
      setClosing(false);
    }
  }

  const create = (
    <Button
      id="newShell"
      disabled={!available || opening}
      size={shell ? 'sm' : 'lg'}
      className={
        shell ? 'h-8 rounded-full px-3 text-xs sm:rounded-lg' : 'rounded-full px-5 sm:rounded-xl'
      }
      onClick={open}
    >
      <Plus className="size-3.5" />
      {opening ? '正在打开' : '新建窗口'}
    </Button>
  );
  return (
    <section
      id="shellView"
      data-id={shell?.id}
      className="flex h-full flex-col gap-2.5 p-2.5 pb-[max(.75rem,env(safe-area-inset-bottom))] sm:gap-3 sm:px-6 sm:py-4"
    >
      {!shell ? (
        <Empty className="px-1">
          <EmptyHeader>
            <EmptyMedia variant="icon" className="size-12 sm:size-14">
              <SquareTerminal className="size-7" />
            </EmptyMedia>
            <EmptyTitle className="max-w-full text-xl font-semibold wrap-anywhere">
              {available ? '在 ' + displayName + ' 上打开终端' : '目标电脑离线'}
            </EmptyTitle>
            <EmptyDescription>
              {available
                ? '从历史记录返回运行中的窗口，或查看已关闭窗口的输出。'
                : '启动电脑客户端后会自动连接。'}
            </EmptyDescription>
            {available &&
              hasWorkspaceHistory &&
              workspace &&
              defaultProject &&
              workspace !== defaultProject && (
                <p
                  title={workspace}
                  className="mt-1 max-w-full truncate font-mono text-xs text-accent-foreground"
                >
                  工作区：{basenameOf(workspace)}
                </p>
              )}
          </EmptyHeader>
          {create}
        </Empty>
      ) : (
        <>
          <div className="flex items-center gap-2">
            <div className="min-w-0 flex-1">
              <div className="flex items-center gap-1">
                <h2 className="truncate font-mono text-base font-semibold">{shell.title}</h2>
                <Button
                  variant="ghost"
                  size="xs"
                  className="text-muted-foreground"
                  title={shell.id}
                  aria-label="复制窗口 ID"
                  onClick={() =>
                    navigator.clipboard
                      .writeText(shell.id)
                      .then(() => toast('已复制窗口 ID'))
                      .catch((e) => toast(message(e)))
                  }
                >
                  <code className="text-xs">{shell.id.slice(0, 7)}</code>
                  <Copy className="size-3" />
                </Button>
              </div>
              <div className="flex items-center gap-1.5 text-xs text-muted-foreground" role="status">
                <span
                  className={cn(
                    'size-2 shrink-0 rounded-full bg-muted-foreground/45',
                    available && shell.state === 'running' && 'bg-primary',
                  )}
                />
                <span className="truncate">
                  {!available && live(shell) ? '等待重连' : shellState(shell)}
                  {!live(shell) && ' · 只读'}
                </span>
                <span className="hidden sm:inline">· {shellTime(shell)}</span>
                {hasWorkspaceHistory &&
                  shell.workspace &&
                  defaultProject &&
                  shell.workspace !== defaultProject && (
                    <span className="hidden truncate font-mono sm:inline" title={shell.workspace}>
                      · {basenameOf(shell.workspace)}
                    </span>
                  )}
              </div>
            </div>
            {live(shell) && (
              <AlertDialog key={shell.id}>
                <AlertDialogTrigger asChild>
                  <Button
                    id="closeShell"
                    variant="outline"
                    disabled={!available || closing || shell.state === 'stopping'}
                    aria-label="关闭窗口"
                    className="max-sm:size-8"
                  >
                    <X />
                    <span className="max-sm:sr-only">关闭窗口</span>
                  </Button>
                </AlertDialogTrigger>
                <AlertDialogContent>
                  <AlertDialogHeader>
                    <AlertDialogTitle>关闭 {shell.title} 窗口？</AlertDialogTitle>
                    <AlertDialogDescription>
                      这会结束当前 Shell，可能中断正在运行的程序。关闭后仍可从历史记录查看输出。
                    </AlertDialogDescription>
                  </AlertDialogHeader>
                  <AlertDialogFooter>
                    <AlertDialogCancel>取消</AlertDialogCancel>
                    <AlertDialogAction variant="destructive" onClick={close}>
                      关闭窗口
                    </AlertDialogAction>
                  </AlertDialogFooter>
                </AlertDialogContent>
              </AlertDialog>
            )}
            {create}
          </div>
          {shell.error && (
            <p role="alert" className="text-sm wrap-anywhere text-destructive">
              {shell.error}
            </p>
          )}
          <Suspense fallback={<div className="flex-1 rounded-xl bg-neutral-950" />}>
            <ShellScreen key={shell.id} session={session} id={shell.id} onChange={onChange} />
          </Suspense>
        </>
      )}
    </section>
  );
}
