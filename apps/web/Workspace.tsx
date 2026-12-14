import { useCallback, useEffect, useRef, useState } from 'react';
import { type Receipt, type Remote } from '../../packages/protocol/remote.js';
import { JobDisplay } from './JobDisplay';
import { AgentForm, selectionFor, type Selection } from './AgentForm';
import { Files } from './Files';
import {
  labels,
  settingsText,
  message,
  type Attachment,
  type Catalog,
  type Device,
  type Job,
  type JobPage,
  type Tab,
} from './types';
import { watch } from './watch';
import { Choice } from './Choice';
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
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip';
import { cn } from '@/lib/utils';
import {
  Bot,
  FileBox,
  History,
  LogOut,
  Monitor,
  Play,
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

type Props = {
  target: string;
  devices: Device[];
  connected: boolean;
  online: boolean;
  remote: Remote;
  toast: (text: string) => void;
  choose: (device: string) => void;
  refreshDevices: () => void;
};

export function Workspace({
  target,
  online,
  connected,
  remote,
  devices,
  choose,
  toast,
  refreshDevices,
}: Props) {
  const [drawer, setDrawer] = useState(false);
  const [wide, setWide] = useState(wideScreen.matches);
  useEffect(() => {
    const resize = () => {
      setWide(wideScreen.matches);
      setDrawer(false);
    };
    wideScreen.addEventListener('change', resize);
    return () => wideScreen.removeEventListener('change', resize);
  }, []);

  const [catalog, setCatalog] = useState<Catalog>();
  const [ready, setReady] = useState(false);
  const available = online && ready;
  const session = { remote, target, available, toast };
  const [tab, setTab] = useState<Tab>('agent');
  const [job, setJob] = useState<Job>();
  const [rows, setRows] = useState<Job[]>([]);
  const [refresh, setRefresh] = useState(0);
  const [command, setCommand] = useState('');
  const [launching, setLaunching] = useState(false);
  const [selection, setSelection] = useState<Selection>();
  const [attachments, setAttachments] = useState<Attachment[]>([]);
  const [prompt, setPrompt] = useState('');
  const [lookup, setLookup] = useState('');
  const generation = useRef(0);
  const updateJob = useCallback((latest: Job) => {
    setJob((active) => (active?.id === latest.id ? latest : active));
  }, []);
  // A live read can be newer than the last history refresh. Prefer it for
  // the selected row so a completed turn cannot briefly appear to be queued.
  const history = job && tab !== 'files' ? rows.map((row) => (row.id === job.id ? job : row)) : rows;

  // Async form actions must still belong to the same device and task after uploads.
  useEffect(
    () => () => {
      generation.current++;
    },
    [],
  );
  function guard() {
    const version = generation.current;
    return () => generation.current === version;
  }

  useEffect(() => {
    if (!online) {
      setReady(false);
      return;
    }
    return watch(async (signal) => {
      const caps = await remote.peer<Catalog>(target, 'catalog', { refresh: false });
      if (signal.aborted) return;
      setCatalog(caps);
      setReady(true);
      setCommand((c) => (caps.commands.includes(c) ? c : (caps.commands[0] ?? '')));
      setSelection((s) => (s && Object.hasOwn(caps.agents, s.agent) ? s : selectionFor(caps)));
    }, toast);
  }, [remote, target, online, toast]);

  useEffect(() => {
    if (!available) return;
    return watch(async (signal) => {
      const items = await remote.peer<Job[]>(target, 'job.list');
      if (!signal.aborted) setRows(items);
      return 2400;
    }, toast);
  }, [available, remote, target, refresh, toast]);

  function clearDraft() {
    setPrompt('');
    setAttachments([]);
  }
  function select(next?: Job) {
    generation.current++;
    setDrawer(false);
    setJob(next);
    clearDraft();
    if (next) {
      setTab(next.kind);
      if (next.kind === 'agent') setSelection(selectionFor(catalog, next.agent, next));
      setRefresh((n) => n + 1);
    }
  }
  function switchTab(next: Tab) {
    if (next !== 'files' && (job?.kind ?? 'agent') !== next) select();
    setDrawer(false);
    setTab(next);
  }
  function attach(receipt: Receipt) {
    if (attachments.length >= 8) return toast('每次最多 8 个附件');
    const keep = job?.kind !== 'terminal';
    switchTab('agent');
    setAttachments([...(keep ? attachments : []), receipt]);
  }
  async function find() {
    const id = lookup.trim();
    if (!/^[a-f0-9]{32}$/.test(id)) return toast('需要 32 位完整任务 ID');
    const current = guard();
    try {
      const page = await remote.peer<JobPage>(target, 'job.read', { id, offset: 0 });
      if (current()) {
        setLookup('');
        select(page.status);
      }
    } catch {
      toast('当前设备未找到这个任务');
    }
  }
  async function refreshAll() {
    refreshDevices();
    setRefresh((n) => n + 1);
    if (!available) return;
    const caps = await remote.peer<Catalog>(target, 'catalog', { refresh: true });
    setCatalog(caps);
    setCommand((c) => (caps.commands.includes(c) ? c : (caps.commands[0] ?? '')));
    setSelection((s) => (s && Object.hasOwn(caps.agents, s.agent) ? s : selectionFor(caps)));
  }
  async function launch() {
    if (!available || !command || launching) return;
    const current = guard();
    setLaunching(true);
    try {
      const started = await remote.peer<Job>(target, 'terminal.start', { command });
      if (current()) select(started);
    } catch (error) {
      toast(message(error));
    } finally {
      setLaunching(false);
    }
  }

  const rail = (
    <aside
      id="rail"
      aria-label="任务历史"
      className="flex h-full min-h-0 flex-col bg-sidebar text-sidebar-foreground"
    >
      <div className="flex h-17 shrink-0 items-center gap-2.5 px-5 text-lg font-semibold tracking-tight">
        <img className="size-8" src="/icon.svg" alt="" />
        Agent Hub
      </div>
      <div className="flex items-center justify-between px-4 pt-2 pb-1">
        <h2 className="text-sm font-medium">任务历史</h2>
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
            aria-label="任务 ID"
            placeholder="粘贴完整任务 ID"
            maxLength={32}
            required
            value={lookup}
            onChange={(e) => setLookup(e.target.value)}
          />
          <InputGroupAddon align="inline-end">
            <InputGroupButton type="submit" aria-label="查找任务" size="icon-sm" disabled={!available}>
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
          {!rows.length && <p className="py-8 text-center text-sm text-muted-foreground">还没有任务</p>}
          {history.map((row) => (
            <Button
              type="button"
              variant="ghost"
              key={row.id}
              aria-current={job?.id === row.id ? 'true' : undefined}
              className="h-auto w-full flex-col items-start gap-1.5 rounded-xl p-3 text-left aria-current:bg-background aria-current:shadow-xs"
              onClick={() => select(row)}
            >
              <span className="w-full truncate font-semibold">{row.title}</span>
              <span className="flex w-full items-center gap-1.5 text-xs text-muted-foreground">
                <span
                  aria-hidden="true"
                  className={cn(
                    'size-2 shrink-0 rounded-full bg-muted-foreground/50',
                    row.state === 'running' && 'bg-emerald-600',
                    (row.state === 'queued' || row.state === 'stopping') && 'bg-amber-600',
                    (row.state === 'failed' || row.state === 'interrupted') && 'bg-destructive',
                  )}
                />
                <span className="truncate">
                  {row.agent || '终端'} · {labels[row.state]}
                </span>
                <code className="ml-auto text-[11px]">{row.id.slice(0, 7)}</code>
              </span>
              {row.kind === 'agent' && (
                <span
                  className="w-full truncate text-xs text-accent-foreground"
                  title={settingsText(row)}
                >
                  {row.model || '默认模型'} ·{' '}
                  {row.effort || (row.effort === undefined ? '强度未记录' : '默认强度')}
                </span>
              )}
            </Button>
          ))}
        </div>
      </ScrollArea>
      <Separator />
      <div className="flex items-center justify-between gap-2 p-3 pb-[max(.75rem,env(safe-area-inset-bottom))]">
        <span id="identity" className="flex min-w-0 items-center gap-2 pl-2 text-sm">
          <Monitor className="size-4 shrink-0 text-muted-foreground" />
          <span className="truncate">{remote.cfg.name}</span>
        </span>
        <Button id="logout" variant="ghost" size="sm" onClick={() => location.reload()}>
          <LogOut />
          断开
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
                  <Button id="historyButton" variant="outline" className="h-10">
                    <History />
                    历史
                  </Button>
                </SheetTrigger>
                <SheetContent side="left" className="gap-0 data-[side=left]:w-[min(90vw,20rem)]">
                  <SheetTitle className="sr-only">任务历史</SheetTitle>
                  <SheetDescription className="sr-only">查找或选择要继续查看的任务</SheetDescription>
                  {rail}
                </SheetContent>
              </Sheet>
            )}
            <Choice
              id="target"
              label="目标电脑"
              value={target}
              className="w-auto max-w-56 bg-muted font-semibold"
              onValueChange={choose}
              placeholder="选择电脑"
              options={devices.map(({ name }) => ({ value: name, label: name }))}
            />
            <Badge
              id="connection"
              variant="secondary"
              role="status"
              className="shrink-0 gap-1.5 rounded-full bg-muted px-2 py-1 text-muted-foreground"
            >
              <span
                aria-hidden="true"
                className={cn('size-1.5 rounded-full bg-muted-foreground', online && 'bg-emerald-600')}
              />
              {!connected ? '已断开' : online ? '在线' : '离线'}
            </Badge>
            {available && catalog?.project && (
              <Tooltip>
                <TooltipTrigger asChild>
                  <Button
                    id="project"
                    variant="ghost"
                    size="sm"
                    className="ml-auto hidden min-w-0 max-w-[55%] shrink font-mono text-xs text-muted-foreground sm:flex"
                  >
                    <span className="truncate">{catalog.project}</span>
                  </Button>
                </TooltipTrigger>
                <TooltipContent side="bottom" className="wrap-anywhere">
                  {catalog.project}
                </TooltipContent>
              </Tooltip>
            )}
          </div>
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
          {/* Keep the same log node and byte offset while browsing files. */}
          <TabsContent
            value={tab === 'files' ? (job?.kind ?? 'agent') : tab}
            forceMount
            hidden={tab === 'files'}
            className="flex min-h-full"
          >
            <section
              id="jobsView"
              className="mx-auto flex min-w-0 w-full max-w-5xl flex-col gap-2 p-4 pb-[max(1rem,env(safe-area-inset-bottom))] sm:gap-3 sm:px-8 sm:pt-6 sm:pb-6"
            >
              <JobDisplay
                key={job?.id ?? ''}
                session={session}
                job={job}
                tab={tab}
                onChange={updateJob}
                fresh={() => select()}
              />
              <AgentForm
                session={session}
                hidden={tab !== 'agent'}
                catalog={catalog}
                job={job}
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
                clearDraft={clearDraft}
              />
              <form
                id="terminalForm"
                className="flex items-center gap-2 sm:gap-3"
                hidden={tab !== 'terminal'}
                onSubmit={(e) => {
                  e.preventDefault();
                  void launch();
                }}
              >
                <Choice
                  label="本机授权命令"
                  id="command"
                  value={command}
                  onValueChange={setCommand}
                  placeholder="无可用命令"
                  options={catalog?.commands.map((c) => ({ label: c, value: c })) ?? []}
                />
                <Button className="h-10" id="launch" disabled={!available || !command || launching}>
                  <Play />
                  后台运行
                </Button>
              </form>
            </section>
          </TabsContent>
          <TabsContent value="files" className="mx-auto w-full max-w-5xl p-4 sm:p-8">
            <Files session={session} attach={attach} />
          </TabsContent>
        </div>
      </Tabs>
    </main>
  );
}
