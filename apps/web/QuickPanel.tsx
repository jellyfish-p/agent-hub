import { useEffect, useMemo, useRef, useState, type KeyboardEvent } from 'react';
import { Dialog } from 'radix-ui';
import {
  ArrowRight,
  ArrowUpRight,
  Bot,
  CornerDownLeft,
  FileIcon,
  Forward,
  Laptop,
  LoaderCircle,
  Search,
  Send,
  ShieldAlert,
  Terminal,
  X,
} from 'lucide-react';
import { toast } from 'sonner';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { cn } from '@/lib/utils';
import { useFleet, type TransferFile } from './fleet';
import { harnessName } from './harnesses';
import { QuickDraft } from './QuickDraft';
import { labels, live, message, type Device, type Job } from './types';

export type QuickIntent =
  | { kind: 'palette' }
  | { kind: 'handoff'; job: Job; summary: string }
  | { kind: 'file'; file: TransferFile };

type PaletteItem =
  | {
      key: string;
      kind: 'approval';
      device: Device;
      job: Job;
      mine: boolean;
      disabled: boolean;
    }
  | {
      key: string;
      kind: 'job';
      device: Device;
      job: Job;
      disabled: boolean;
    }
  | {
      key: string;
      kind: 'device';
      device: Device;
      project: string;
      disabled: boolean;
    }
  | {
      key: string;
      kind: 'command';
      device: Device;
      command: string;
      disabled: boolean;
    };

function deviceLabel(device: Device) {
  return device.alias || device.name;
}

function deviceFullLabel(device: Device | undefined, fallback: string) {
  if (!device) return fallback;
  return device.alias ? `${device.alias} (${device.name})` : device.name;
}

function matchesTokens(tokens: string[], fields: Array<string | undefined>) {
  if (!tokens.length) return true;
  const haystack = fields.filter(Boolean).join(' ').toLowerCase();
  return tokens.every((token) => haystack.includes(token));
}

function sortDevices(list: Device[]) {
  return [...list].sort((a, b) => Number(b.online) - Number(a.online));
}

function buildHandoffPrompt(sourceLabel: string, job: Job, summary: string) {
  const head = `接力自 ${sourceLabel} 的任务「${job.title}」`;
  const body = summary.trim();
  return body ? `${head}\n\n来源结果摘要：\n${body}\n\n请继续处理：` : `${head}\n\n请继续处理：`;
}

function intentKey(intent: QuickIntent) {
  if (intent.kind === 'palette') return 'palette';
  if (intent.kind === 'handoff') return `handoff:${intent.job.id}:${intent.summary.length}`;
  return `file:${intent.file.id ?? ''}:${intent.file.name}`;
}

export function QuickPanel() {
  const { panel, openPanel } = useFleet();

  useEffect(() => {
    function onKeyDown(e: globalThis.KeyboardEvent) {
      if (e.isComposing || e.key === 'Process') return;
      if ((e.metaKey || e.ctrlKey) && !e.altKey && !e.shiftKey && e.key.toLowerCase() === 'k') {
        e.preventDefault();
        e.stopPropagation();
        openPanel(panel ? null : { kind: 'palette' });
      }
    }
    window.addEventListener('keydown', onKeyDown, true);
    return () => window.removeEventListener('keydown', onKeyDown, true);
  }, [panel, openPanel]);

  return (
    <Dialog.Root
      open={panel !== null}
      onOpenChange={(next) => {
        if (!next) openPanel(null);
      }}
    >
      <Dialog.Portal>
        <Dialog.Overlay className="fixed inset-0 z-50 bg-black/20 duration-100 supports-backdrop-filter:backdrop-blur-[2px] data-open:animate-in data-open:fade-in-0 data-closed:animate-out data-closed:fade-out-0" />
        <Dialog.Content
          aria-describedby="quickPanelDesc"
          onOpenAutoFocus={(e) => e.preventDefault()}
          className="fixed top-[max(1rem,6dvh)] left-1/2 z-50 flex max-h-[calc(100dvh_-_max(1rem,6dvh)_-_1rem)] w-[min(36rem,calc(100vw-1rem))] -translate-x-1/2 flex-col overflow-hidden rounded-2xl border border-border bg-popover text-popover-foreground shadow-[0_20px_50px_-14px_rgba(19,47,40,0.28),0_4px_14px_rgba(19,47,40,0.08)] duration-100 outline-none data-open:animate-in data-open:fade-in-0 data-open:zoom-in-95 data-closed:animate-out data-closed:fade-out-0 data-closed:zoom-out-95"
        >
          <Dialog.Title className="sr-only">
            {panel?.kind === 'handoff'
              ? '接力任务到其他设备'
              : panel?.kind === 'file'
                ? '发送文件到其他设备'
                : '快捷指令面板'}
          </Dialog.Title>
          <Dialog.Description id="quickPanelDesc" className="sr-only">
            搜索设备、进行中任务、待审批与登记命令，或跨设备快捷派单与转发文件。
          </Dialog.Description>
          {panel && <QuickPanelBody key={intentKey(panel)} intent={panel} />}
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  );
}

function QuickPanelBody({ intent }: { intent: QuickIntent }) {
  const { devices, target, openPanel } = useFleet();
  const [draftTarget, setDraftTarget] = useState<string | null>(null);

  const sourceDevice = devices.find((d) => d.name === target);
  const sourceLabel = deviceFullLabel(sourceDevice, target);
  const [handoffPrompt, setHandoffPrompt] = useState(() =>
    intent.kind === 'handoff' ? buildHandoffPrompt(sourceLabel, intent.job, intent.summary) : '',
  );

  if (draftTarget) {
    const dest: Device = devices.find((d) => d.name === draftTarget) ?? {
      name: draftTarget,
      alias: '',
      os: '',
      online: false,
    };

    if (intent.kind === 'handoff') {
      return (
        <QuickDraft
          key={dest.name}
          dest={dest}
          backLabel="更换设备"
          onBack={() => setDraftTarget(null)}
          contextBanner={`接力来源：${sourceLabel} · ${intent.job.title}`}
          initialPrompt={handoffPrompt}
          onPromptChange={setHandoffPrompt}
          outboxSource={target}
          onDispatched={() => openPanel(null)}
        />
      );
    }

    if (intent.kind === 'file') {
      const hasId = Boolean(intent.file.id);
      return (
        <QuickDraft
          key={dest.name}
          dest={dest}
          backLabel="更换设备"
          onBack={() => setDraftTarget(null)}
          contextBanner={`附带${hasId ? '临时文件' : '发件箱文件'}：${intent.file.name}`}
          initialAttachments={intent.file.id ? [intent.file] : []}
          initialOutbox={intent.file.id ? [] : [intent.file.name]}
          onDispatched={() => openPanel(null)}
        />
      );
    }

    return (
      <QuickDraft
        key={dest.name}
        dest={dest}
        backLabel="返回"
        onBack={() => setDraftTarget(null)}
        onDispatched={() => openPanel(null)}
      />
    );
  }

  if (intent.kind === 'palette') {
    return <QuickPalette onDraft={setDraftTarget} />;
  }

  return <QuickTargetPicker intent={intent} sourceLabel={sourceLabel} onSelectDraft={setDraftTarget} />;
}

function QuickPalette({ onDraft }: { onDraft: (deviceName: string) => void }) {
  const { devices, target, overview, remote, connected, catalog, status, choose, dispatch, openPanel } =
    useFleet();
  const [query, setQuery] = useState('');
  const [selectedKey, setSelectedKey] = useState<string | null>(null);
  const [busyKey, setBusyKey] = useState('');

  const inputRef = useRef<HTMLInputElement>(null);
  const itemRefs = useRef(new Map<string, HTMLElement>());
  const generation = useRef(0);

  useEffect(
    () => () => {
      generation.current++;
    },
    [],
  );

  useEffect(() => {
    inputRef.current?.focus();
  }, []);

  const tokens = useMemo(() => query.trim().toLowerCase().split(/\s+/).filter(Boolean), [query]);

  const sections = useMemo(() => {
    const approvals: Extract<PaletteItem, { kind: 'approval' }>[] = [];
    const jobs: Extract<PaletteItem, { kind: 'job' }>[] = [];
    const deviceItems: Extract<PaletteItem, { kind: 'device' }>[] = [];
    const commands: Extract<PaletteItem, { kind: 'command' }>[] = [];

    const ordered = sortDevices(devices);
    for (const device of ordered) {
      const st = status(device.name);
      const cat = catalog(device.name);
      const project = cat?.project || st?.project || '';
      const offline = !device.online;

      for (const job of st?.jobs ?? []) {
        if (job.approval_id) {
          const mine = job.owner === remote.cfg.name;
          if (
            matchesTokens(tokens, [
              '审批',
              mine ? '待你审批' : job.owner,
              job.title,
              job.id,
              job.agent,
              job.agent && harnessName(job.agent),
              device.alias,
              device.name,
              device.os,
            ])
          ) {
            approvals.push({
              key: `approval:${device.name}:${job.id}`,
              kind: 'approval',
              device,
              job,
              mine,
              disabled: offline,
            });
          }
        } else if (live(job)) {
          if (
            matchesTokens(tokens, [
              '任务',
              labels[job.state],
              job.title,
              job.id,
              job.agent,
              job.agent && harnessName(job.agent),
              device.alias,
              device.name,
              device.os,
            ])
          ) {
            jobs.push({
              key: `job:${device.name}:${job.id}`,
              kind: 'job',
              device,
              job,
              disabled: offline,
            });
          }
        }
      }

      if (matchesTokens(tokens, [device.alias, device.name, device.os, project])) {
        deviceItems.push({
          key: `device:${device.name}`,
          kind: 'device',
          device,
          project,
          disabled: offline,
        });
      }

      if (device.online && cat?.commands?.length) {
        const unique = Array.from(new Set(cat.commands.filter(Boolean)));
        for (const command of unique) {
          if (matchesTokens(tokens, ['命令', command, device.alias, device.name, device.os])) {
            commands.push({
              key: `cmd:${device.name}:${command}`,
              kind: 'command',
              device,
              command,
              disabled: !connected,
            });
          }
        }
      }
    }

    approvals.sort(
      (a, b) =>
        Number(b.mine) - Number(a.mine) ||
        Number(a.disabled) - Number(b.disabled) ||
        b.job.started - a.job.started,
    );
    jobs.sort(
      (a, b) =>
        Number(a.disabled) - Number(b.disabled) ||
        (!overview ? Number(b.device.name === target) - Number(a.device.name === target) : 0) ||
        b.job.started - a.job.started,
    );

    return { approvals, jobs, deviceItems, commands };
  }, [devices, status, catalog, remote.cfg.name, tokens, target, overview, connected]);

  const flatEnabled = useMemo<PaletteItem[]>(() => {
    const all: PaletteItem[] = [
      ...sections.approvals,
      ...sections.jobs,
      ...sections.deviceItems,
      ...sections.commands,
    ];
    return all.filter((item) => !item.disabled);
  }, [sections]);

  // Never auto-highlight a registered command when the list updates, so a stray
  // Enter right after typing a filter cannot execute a remote command by accident.
  const firstSafeKey = useMemo(
    () =>
      flatEnabled.find((item) => item.kind !== 'command')?.key ??
      (flatEnabled.length === 1 &&
      flatEnabled[0].kind === 'command' &&
      tokens.includes(flatEnabled[0].command.toLowerCase())
        ? flatEnabled[0].key
        : null),
    [flatEnabled, tokens],
  );

  const activeKey =
    selectedKey && flatEnabled.some((item) => item.key === selectedKey) ? selectedKey : firstSafeKey;
  const activeItem = activeKey ? flatEnabled.find((item) => item.key === activeKey) : undefined;

  useEffect(() => {
    if (!activeKey) return;
    itemRefs.current.get(activeKey)?.scrollIntoView({ block: 'nearest' });
  }, [activeKey]);

  async function runCommand(device: Device, command: string, key: string) {
    if (busyKey || !connected || !device.online) return;
    const version = generation.current;
    const current = () => generation.current === version;
    setBusyKey(key);
    try {
      await dispatch({ target: device.name, command, current });
      if (current()) openPanel(null);
    } catch (error) {
      toast.error(message(error));
    } finally {
      if (current()) setBusyKey('');
    }
  }

  function activate(item: PaletteItem) {
    if (item.disabled || busyKey) return;
    if (item.kind === 'approval' || item.kind === 'job') {
      choose(item.device.name, item.job);
      openPanel(null);
      return;
    }
    if (item.kind === 'device') {
      onDraft(item.device.name);
      return;
    }
    void runCommand(item.device, item.command, item.key);
  }

  function handleSearchKeyDown(e: KeyboardEvent<HTMLInputElement>) {
    if (
      e.nativeEvent.isComposing ||
      e.keyCode === 229 ||
      e.key === 'Process' ||
      (e.key === 'Enter' && e.repeat)
    )
      return;
    if (e.key === 'ArrowDown') {
      if (!flatEnabled.length) return;
      e.preventDefault();
      if (!activeKey) {
        setSelectedKey(flatEnabled[0].key);
        return;
      }
      const index = flatEnabled.findIndex((item) => item.key === activeKey);
      const next = index < 0 ? 0 : (index + 1) % flatEnabled.length;
      setSelectedKey(flatEnabled[next].key);
      return;
    }
    if (e.key === 'ArrowUp') {
      if (!flatEnabled.length) return;
      e.preventDefault();
      if (!activeKey) {
        setSelectedKey(flatEnabled[flatEnabled.length - 1].key);
        return;
      }
      const index = flatEnabled.findIndex((item) => item.key === activeKey);
      const next = index <= 0 ? flatEnabled.length - 1 : index - 1;
      setSelectedKey(flatEnabled[next].key);
      return;
    }
    if (e.key === 'Enter' && activeItem) {
      e.preventDefault();
      activate(activeItem);
    }
  }

  const totalCount =
    sections.approvals.length +
    sections.jobs.length +
    sections.deviceItems.length +
    sections.commands.length;
  const onlyCommands = flatEnabled.length > 0 && !firstSafeKey;

  function setItemRef(key: string) {
    return (node: HTMLElement | null) => {
      if (node) itemRefs.current.set(key, node);
      else itemRefs.current.delete(key);
    };
  }

  return (
    <div className="flex min-h-0 flex-1 flex-col overflow-hidden text-left">
      <div className="flex shrink-0 items-center gap-2 border-b border-border/80 px-3 py-2.5">
        <Search className="size-4 shrink-0 text-muted-foreground" aria-hidden="true" />
        <input
          ref={inputRef}
          type="text"
          role="combobox"
          aria-expanded="true"
          aria-controls="quickPaletteList"
          aria-label="搜索设备、进行中任务、待审批或命令"
          placeholder="搜索设备、待审批、进行中任务或登记命令…"
          autoComplete="off"
          spellCheck={false}
          value={query}
          onChange={(e) => {
            setQuery(e.target.value);
            setSelectedKey(null);
          }}
          onKeyDown={handleSearchKeyDown}
          className="h-8 min-w-0 flex-1 bg-transparent text-sm text-foreground placeholder:text-muted-foreground outline-none"
        />
        {query && (
          <Button
            type="button"
            variant="ghost"
            size="icon-xs"
            aria-label="清空搜索"
            onClick={() => {
              setQuery('');
              setSelectedKey(null);
              inputRef.current?.focus();
            }}
            className="text-muted-foreground"
          >
            <X />
          </Button>
        )}
        <Dialog.Close asChild>
          <Button
            type="button"
            variant="ghost"
            size="icon-xs"
            aria-label="关闭快捷面板"
            className="text-muted-foreground"
          >
            <X />
          </Button>
        </Dialog.Close>
      </div>

      <div
        id="quickPaletteList"
        role="listbox"
        aria-label="快捷指令结果"
        className="min-h-0 flex-1 space-y-3 overflow-y-auto overscroll-contain p-2"
      >
        {!totalCount && (
          <p className="px-3 py-10 text-center text-sm text-muted-foreground">
            {query.trim() ? `没有匹配「${query.trim()}」的内容` : '暂无可用设备或任务'}
          </p>
        )}

        {sections.approvals.length > 0 && (
          <section className="space-y-1">
            <SectionHeading title="待审批" count={sections.approvals.length} priority />
            {sections.approvals.map((item) => {
              const active = activeKey === item.key;
              return (
                <button
                  key={item.key}
                  ref={setItemRef(item.key)}
                  type="button"
                  role="option"
                  aria-selected={active}
                  disabled={item.disabled || !!busyKey}
                  onMouseMove={() => {
                    if (!item.disabled) setSelectedKey(item.key);
                  }}
                  onClick={() => activate(item)}
                  className={cn(
                    'flex min-h-11 w-full items-start gap-2.5 rounded-xl px-2.5 py-2 text-left transition-colors outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:cursor-not-allowed disabled:opacity-50',
                    active ? 'bg-secondary/90 text-foreground' : 'hover:bg-muted/70',
                  )}
                >
                  <span
                    aria-hidden="true"
                    className={cn(
                      'mt-0.5 flex size-7 shrink-0 items-center justify-center rounded-lg',
                      item.mine ? 'bg-amber-500/15 text-amber-800' : 'bg-muted text-muted-foreground',
                    )}
                  >
                    <ShieldAlert className="size-4" />
                  </span>
                  <span className="min-w-0 flex-1">
                    <span className="flex min-w-0 items-center gap-1.5">
                      <span className="truncate text-sm font-medium text-foreground">
                        {item.job.title}
                      </span>
                      <Badge
                        variant="secondary"
                        className={cn(
                          'h-5 shrink-0 px-1.5 text-[11px]',
                          item.mine && 'border border-amber-600/25 bg-amber-500/15 text-amber-900',
                        )}
                      >
                        {item.mine ? '待你审批' : `待 ${item.job.owner} 审批`}
                      </Badge>
                    </span>
                    <span className="mt-0.5 flex min-w-0 items-center gap-1.5 text-xs text-muted-foreground">
                      <span className="truncate">{deviceLabel(item.device)}</span>
                      {item.job.agent && (
                        <>
                          <span aria-hidden="true">·</span>
                          <span className="shrink-0">{harnessName(item.job.agent)}</span>
                        </>
                      )}
                      {item.disabled && (
                        <>
                          <span aria-hidden="true">·</span>
                          <span className="shrink-0">离线</span>
                        </>
                      )}
                    </span>
                  </span>
                  <ArrowUpRight
                    className="mt-1 size-4 shrink-0 text-muted-foreground/70"
                    aria-hidden="true"
                  />
                </button>
              );
            })}
          </section>
        )}

        {sections.jobs.length > 0 && (
          <section className="space-y-1">
            <SectionHeading title="进行中任务" count={sections.jobs.length} />
            {sections.jobs.map((item) => {
              const active = activeKey === item.key;
              return (
                <button
                  key={item.key}
                  ref={setItemRef(item.key)}
                  type="button"
                  role="option"
                  aria-selected={active}
                  disabled={item.disabled || !!busyKey}
                  onMouseMove={() => {
                    if (!item.disabled) setSelectedKey(item.key);
                  }}
                  onClick={() => activate(item)}
                  className={cn(
                    'flex min-h-11 w-full items-start gap-2.5 rounded-xl px-2.5 py-2 text-left transition-colors outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:cursor-not-allowed disabled:opacity-50',
                    active ? 'bg-secondary/90 text-foreground' : 'hover:bg-muted/70',
                  )}
                >
                  <span
                    aria-hidden="true"
                    className="mt-0.5 flex size-7 shrink-0 items-center justify-center rounded-lg bg-secondary/75 text-accent-foreground"
                  >
                    <Bot className="size-4" />
                  </span>
                  <span className="min-w-0 flex-1">
                    <span className="flex min-w-0 items-center gap-1.5">
                      <span className="truncate text-sm font-medium text-foreground">
                        {item.job.title}
                      </span>
                      <code className="ml-auto shrink-0 font-mono text-[11px] text-muted-foreground">
                        {item.job.id.slice(0, 7)}
                      </code>
                    </span>
                    <span className="mt-0.5 flex min-w-0 items-center gap-1.5 text-xs text-muted-foreground">
                      <span
                        aria-hidden="true"
                        className={cn(
                          'size-1.5 shrink-0 rounded-full',
                          item.job.state === 'running' ? 'bg-emerald-600' : 'bg-amber-600',
                        )}
                      />
                      <span className="truncate">{deviceLabel(item.device)}</span>
                      <span aria-hidden="true">·</span>
                      <span className="shrink-0">
                        {item.job.agent ? `${harnessName(item.job.agent)} · ` : ''}
                        {labels[item.job.state]}
                      </span>
                      {item.disabled && (
                        <>
                          <span aria-hidden="true">·</span>
                          <span className="shrink-0">离线</span>
                        </>
                      )}
                    </span>
                  </span>
                  <ArrowUpRight
                    className="mt-1 size-4 shrink-0 text-muted-foreground/70"
                    aria-hidden="true"
                  />
                </button>
              );
            })}
          </section>
        )}

        {sections.deviceItems.length > 0 && (
          <section className="space-y-1">
            <SectionHeading title="设备" count={sections.deviceItems.length} />
            {sections.deviceItems.map((item) => {
              const active = activeKey === item.key;
              const isCurrent = !overview && item.device.name === target;
              return (
                <div
                  key={item.key}
                  ref={setItemRef(item.key)}
                  role="option"
                  aria-selected={active}
                  aria-disabled={item.disabled || undefined}
                  onMouseMove={() => {
                    if (!item.disabled) setSelectedKey(item.key);
                  }}
                  className={cn(
                    'flex min-h-11 items-center gap-1.5 rounded-xl px-2 py-1.5 transition-colors',
                    item.disabled && 'opacity-55',
                    active && !item.disabled
                      ? 'bg-secondary/90 text-foreground'
                      : !item.disabled && 'hover:bg-muted/70',
                  )}
                >
                  <button
                    type="button"
                    disabled={item.disabled || !!busyKey}
                    aria-label={`向 ${deviceLabel(item.device)} 快捷派单`}
                    onClick={() => activate(item)}
                    className="flex min-w-0 flex-1 items-center gap-2.5 rounded-lg px-1 py-0.5 text-left outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:cursor-not-allowed"
                  >
                    <span
                      aria-hidden="true"
                      className="hidden size-7 shrink-0 items-center justify-center rounded-lg bg-sidebar text-primary min-[380px]:flex"
                    >
                      <Laptop className="size-4" />
                    </span>
                    <span className="min-w-0 flex-1">
                      <span className="flex min-w-0 items-center gap-1.5">
                        <span
                          aria-hidden="true"
                          className={cn(
                            'size-1.5 shrink-0 rounded-full',
                            item.device.online ? 'bg-emerald-600' : 'bg-muted-foreground/45',
                          )}
                        />
                        <span className="truncate text-sm font-medium text-foreground">
                          {deviceLabel(item.device)}
                        </span>
                        {isCurrent && (
                          <Badge variant="secondary" className="h-4.5 px-1.5 text-[10px]">
                            当前
                          </Badge>
                        )}
                        {item.disabled && (
                          <Badge variant="outline" className="h-4.5 px-1.5 text-[10px]">
                            离线
                          </Badge>
                        )}
                      </span>
                      <span className="mt-0.5 block truncate text-xs text-muted-foreground">
                        {item.device.alias && `${item.device.name} · `}
                        {item.device.os || '系统未知'}
                        {item.project && ` · ${item.project}`}
                      </span>
                    </span>
                  </button>

                  {!item.disabled && (
                    <div className="flex shrink-0 items-center gap-1">
                      <Button
                        type="button"
                        size="xs"
                        variant={active ? 'default' : 'secondary'}
                        disabled={!!busyKey}
                        aria-label={`向 ${deviceLabel(item.device)} 派单`}
                        onClick={() => onDraft(item.device.name)}
                        className="h-7 px-2"
                      >
                        <Send className="size-3" aria-hidden="true" />
                        派单
                      </Button>
                      <Button
                        type="button"
                        size="xs"
                        variant="outline"
                        disabled={!!busyKey}
                        aria-label={`跳转到 ${deviceLabel(item.device)}`}
                        onClick={() => {
                          choose(item.device.name);
                          openPanel(null);
                        }}
                        className="h-7 bg-background px-2 text-muted-foreground hover:text-foreground"
                      >
                        <ArrowUpRight className="size-3" aria-hidden="true" />
                        {isCurrent ? '查看' : overview ? '进入' : '切换'}
                      </Button>
                    </div>
                  )}
                </div>
              );
            })}
          </section>
        )}

        {sections.commands.length > 0 && (
          <section className="space-y-1">
            <SectionHeading title="登记命令" count={sections.commands.length} />
            {sections.commands.map((item) => {
              const active = activeKey === item.key;
              const running = busyKey === item.key;
              return (
                <button
                  key={item.key}
                  ref={setItemRef(item.key)}
                  type="button"
                  role="option"
                  aria-selected={active}
                  disabled={item.disabled || !!busyKey}
                  onMouseMove={() => {
                    if (!item.disabled) setSelectedKey(item.key);
                  }}
                  onClick={() => activate(item)}
                  className={cn(
                    'flex min-h-10 w-full items-center gap-2.5 rounded-xl px-2.5 py-2 text-left transition-colors outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:cursor-not-allowed disabled:opacity-50',
                    active ? 'bg-secondary/90 text-foreground' : 'hover:bg-muted/70',
                  )}
                >
                  <span
                    aria-hidden="true"
                    className="flex size-7 shrink-0 items-center justify-center rounded-lg bg-muted text-foreground/80"
                  >
                    {running ? (
                      <LoaderCircle className="size-4 motion-safe:animate-spin" />
                    ) : (
                      <Terminal className="size-4" />
                    )}
                  </span>
                  <span className="min-w-0 flex-1">
                    <code className="block truncate font-mono text-xs font-medium text-foreground">
                      {item.command}
                    </code>
                    <span className="mt-0.5 block truncate text-xs text-muted-foreground">
                      {deviceLabel(item.device)}
                      {item.device.alias && ` · ${item.device.name}`}
                    </span>
                  </span>
                  <Badge variant="outline" className="h-5 shrink-0 px-1.5 text-[10px]">
                    运行
                  </Badge>
                </button>
              );
            })}
          </section>
        )}
      </div>

      <div className="flex shrink-0 flex-wrap items-center justify-between gap-2 border-t border-border/80 bg-sidebar/55 px-3 py-2 text-[11px] text-muted-foreground">
        <span className="min-w-0 truncate">
          {onlyCommands && !activeItem
            ? '按 ↓ 选择登记命令后回车执行'
            : activeItem?.kind === 'command'
              ? 'Enter 运行所选登记命令'
              : activeItem?.kind === 'device'
                ? 'Enter 打开派单草稿 · 点右侧按钮可切换设备'
                : '↑↓ 选择 · Enter 打开 · Esc 关闭'}
        </span>
        <span className="inline-flex shrink-0 items-center gap-1 font-mono text-[10px]">
          <CornerDownLeft className="size-3" aria-hidden="true" />
          Cmd/Ctrl+K
        </span>
      </div>
    </div>
  );
}

function QuickTargetPicker({
  intent,
  sourceLabel,
  onSelectDraft,
}: {
  intent: Extract<QuickIntent, { kind: 'handoff' | 'file' }>;
  sourceLabel: string;
  onSelectDraft: (deviceName: string) => void;
}) {
  const { devices, target, connected, forward, openPanel } = useFleet();
  const [query, setQuery] = useState('');
  const [selectedName, setSelectedName] = useState<string | null>(null);
  const [busyName, setBusyName] = useState('');

  const inputRef = useRef<HTMLInputElement>(null);
  const itemRefs = useRef(new Map<string, HTMLElement>());
  const generation = useRef(0);

  useEffect(
    () => () => {
      generation.current++;
    },
    [],
  );

  useEffect(() => {
    inputRef.current?.focus();
  }, []);

  const tokens = useMemo(() => query.trim().toLowerCase().split(/\s+/).filter(Boolean), [query]);

  const others = useMemo(
    () =>
      sortDevices(devices.filter((d) => d.name !== target)).filter((d) =>
        matchesTokens(tokens, [d.alias, d.name, d.os]),
      ),
    [devices, target, tokens],
  );

  const onlineOthers = useMemo(() => others.filter((d) => d.online), [others]);

  const activeName =
    selectedName && onlineOthers.some((d) => d.name === selectedName)
      ? selectedName
      : (onlineOthers[0]?.name ?? null);

  useEffect(() => {
    if (!activeName) return;
    itemRefs.current.get(activeName)?.scrollIntoView({ block: 'nearest' });
  }, [activeName]);

  async function handleForward(dest: Device) {
    if (intent.kind !== 'file' || busyName || !connected || !dest.online) return;
    const version = generation.current;
    const current = () => generation.current === version;
    setBusyName(dest.name);
    try {
      // Forward does not require target catalog to be loaded.
      await forward(dest.name, intent.file);
      toast.success(`已转发「${intent.file.name}」到 ${deviceLabel(dest)}`);
      if (current()) openPanel(null);
    } catch (error) {
      toast.error(message(error));
    } finally {
      if (current()) setBusyName('');
    }
  }

  function handleKeyDown(e: KeyboardEvent<HTMLInputElement>) {
    if (
      e.nativeEvent.isComposing ||
      e.keyCode === 229 ||
      e.key === 'Process' ||
      (e.key === 'Enter' && e.repeat)
    )
      return;
    if (e.key === 'ArrowDown') {
      if (!onlineOthers.length) return;
      e.preventDefault();
      const index = onlineOthers.findIndex((d) => d.name === activeName);
      const next = index < 0 ? 0 : (index + 1) % onlineOthers.length;
      setSelectedName(onlineOthers[next].name);
      return;
    }
    if (e.key === 'ArrowUp') {
      if (!onlineOthers.length) return;
      e.preventDefault();
      const index = onlineOthers.findIndex((d) => d.name === activeName);
      const next = index <= 0 ? onlineOthers.length - 1 : index - 1;
      setSelectedName(onlineOthers[next].name);
      return;
    }
    if (e.key === 'Enter' && activeName && !busyName) {
      e.preventDefault();
      // Enter opens the editable draft view rather than immediately triggering side effects.
      onSelectDraft(activeName);
    }
  }

  const isFile = intent.kind === 'file';
  const hasAnyOther = devices.some((d) => d.name !== target);

  return (
    <div className="flex min-h-0 flex-1 flex-col overflow-hidden text-left">
      <div className="flex shrink-0 items-start justify-between gap-2 border-b border-border/80 bg-sidebar/55 px-3.5 py-3">
        <div className="min-w-0 flex-1">
          <h2 className="text-sm font-semibold text-foreground">
            {isFile ? '发送文件到其他设备' : '选择接力目标设备'}
          </h2>
          {isFile ? (
            <p className="mt-1 flex min-w-0 items-center gap-1.5 text-xs text-muted-foreground">
              <FileIcon className="size-3.5 shrink-0 text-accent-foreground" aria-hidden="true" />
              <span className="truncate font-medium text-foreground" title={intent.file.name}>
                {intent.file.name}
              </span>
              <Badge variant="secondary" className="h-4.5 shrink-0 px-1.5 text-[10px]">
                {intent.file.id ? '临时文件' : '发件箱'}
              </Badge>
            </p>
          ) : (
            <p className="mt-1 truncate text-xs text-muted-foreground" title={intent.job.title}>
              来源：{sourceLabel} · {intent.job.title}
            </p>
          )}
        </div>
        <Dialog.Close asChild>
          <Button
            type="button"
            variant="ghost"
            size="icon-xs"
            aria-label="关闭快捷面板"
            className="shrink-0 text-muted-foreground"
          >
            <X />
          </Button>
        </Dialog.Close>
      </div>

      <div className="flex shrink-0 items-center gap-2 border-b border-border/70 px-3 py-2">
        <Search className="size-4 shrink-0 text-muted-foreground" aria-hidden="true" />
        <input
          ref={inputRef}
          type="text"
          aria-label="筛选目标设备"
          placeholder="筛选其他设备（别名、ID 或系统）…"
          autoComplete="off"
          spellCheck={false}
          value={query}
          onChange={(e) => {
            setQuery(e.target.value);
            setSelectedName(null);
          }}
          onKeyDown={handleKeyDown}
          className="h-7 min-w-0 flex-1 bg-transparent text-sm text-foreground placeholder:text-muted-foreground outline-none"
        />
        {query && (
          <Button
            type="button"
            variant="ghost"
            size="icon-xs"
            aria-label="清空筛选"
            onClick={() => {
              setQuery('');
              setSelectedName(null);
              inputRef.current?.focus();
            }}
            className="text-muted-foreground"
          >
            <X />
          </Button>
        )}
      </div>

      <div
        role="listbox"
        aria-label="可选目标设备"
        className="min-h-0 flex-1 space-y-1 overflow-y-auto overscroll-contain p-2"
      >
        {!others.length ? (
          <p className="px-3 py-10 text-center text-sm text-muted-foreground">
            {!hasAnyOther ? '当前没有其他已配对设备' : `没有匹配「${query.trim()}」的设备`}
          </p>
        ) : (
          others.map((device) => {
            const disabled = !device.online;
            const active = activeName === device.name;
            const forwarding = busyName === device.name;
            return (
              <div
                key={device.name}
                ref={(node) => {
                  if (node) itemRefs.current.set(device.name, node);
                  else itemRefs.current.delete(device.name);
                }}
                role="option"
                aria-selected={active}
                aria-disabled={disabled || undefined}
                onMouseMove={() => {
                  if (!disabled) setSelectedName(device.name);
                }}
                className={cn(
                  'flex min-h-11 items-center gap-1.5 rounded-xl px-2 py-1.5 transition-colors',
                  disabled && 'opacity-55',
                  active && !disabled
                    ? 'bg-secondary/90 text-foreground'
                    : !disabled && 'hover:bg-muted/70',
                )}
              >
                <button
                  type="button"
                  disabled={disabled || !!busyName}
                  onClick={() => onSelectDraft(device.name)}
                  className="flex min-w-0 flex-1 items-center gap-2.5 rounded-lg px-1 py-0.5 text-left outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:cursor-not-allowed"
                >
                  <span
                    aria-hidden="true"
                    className="hidden size-7 shrink-0 items-center justify-center rounded-lg bg-sidebar text-primary min-[380px]:flex"
                  >
                    <Laptop className="size-4" />
                  </span>
                  <span className="min-w-0 flex-1">
                    <span className="flex min-w-0 items-center gap-1.5">
                      <span
                        aria-hidden="true"
                        className={cn(
                          'size-1.5 shrink-0 rounded-full',
                          device.online ? 'bg-emerald-600' : 'bg-muted-foreground/45',
                        )}
                      />
                      <span className="truncate text-sm font-medium text-foreground">
                        {deviceLabel(device)}
                      </span>
                      {disabled && (
                        <Badge variant="outline" className="h-4.5 px-1.5 text-[10px]">
                          离线
                        </Badge>
                      )}
                    </span>
                    <span className="mt-0.5 block truncate text-xs text-muted-foreground">
                      {device.alias && `${device.name} · `}
                      {device.os || '系统未知'}
                    </span>
                  </span>
                </button>

                {!disabled &&
                  (isFile ? (
                    <div className="flex shrink-0 items-center gap-1">
                      <Button
                        type="button"
                        size="xs"
                        variant="outline"
                        disabled={!connected || !!busyName}
                        aria-label={`只转发到 ${deviceLabel(device)}`}
                        onClick={() => void handleForward(device)}
                        className="h-7 bg-background px-2"
                      >
                        {forwarding ? (
                          <LoaderCircle className="size-3 motion-safe:animate-spin" />
                        ) : (
                          <Forward className="size-3" aria-hidden="true" />
                        )}
                        转发
                      </Button>
                      <Button
                        type="button"
                        size="xs"
                        variant={active ? 'default' : 'secondary'}
                        disabled={!!busyName}
                        aria-label={`发送到 ${deviceLabel(device)} 并派单`}
                        onClick={() => onSelectDraft(device.name)}
                        className="h-7 px-2"
                      >
                        <Send className="size-3" aria-hidden="true" />
                        派单
                      </Button>
                    </div>
                  ) : (
                    <Button
                      type="button"
                      size="xs"
                      variant={active ? 'default' : 'secondary'}
                      onClick={() => onSelectDraft(device.name)}
                      className="h-7 shrink-0 px-2"
                    >
                      编辑草稿
                      <ArrowRight className="size-3" aria-hidden="true" />
                    </Button>
                  ))}
              </div>
            );
          })
        )}
      </div>

      <div className="flex shrink-0 items-center justify-between gap-2 border-t border-border/80 bg-sidebar/55 px-3 py-2 text-[11px] text-muted-foreground">
        <span className="min-w-0 truncate">
          {isFile
            ? '点「转发」仅传到临时目录，点「派单」或回车进入草稿'
            : '选择目标后将打开可编辑草稿，不会自动发送'}
        </span>
      </div>
    </div>
  );
}

function SectionHeading({
  title,
  count,
  priority = false,
}: {
  title: string;
  count: number;
  priority?: boolean;
}) {
  return (
    <div className="flex items-center justify-between px-2.5 pt-1 pb-0.5">
      <span
        className={cn(
          'text-[11px] font-semibold tracking-wide',
          priority ? 'text-amber-800' : 'text-muted-foreground',
        )}
      >
        {title}
      </span>
      <span className="text-[11px] text-muted-foreground/80 tabular-nums">{count}</span>
    </div>
  );
}
