import { useEffect, useState, type ReactNode } from 'react';
import {
  Copy,
  Download,
  FileArchive,
  FileCode2,
  FileIcon,
  FileText,
  FolderOpen,
  FolderUp,
  Forward,
  HardDrive,
  Image as ImageIcon,
  Library,
  LoaderCircle,
  MonitorOff,
  Paperclip,
  RefreshCw,
  Search,
  Send,
  Share2,
  Trash2,
  Upload,
  X,
  type LucideIcon,
} from 'lucide-react';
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
import {
  InputGroup,
  InputGroupAddon,
  InputGroupButton,
  InputGroupInput,
} from '@/components/ui/input-group';
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip';
import { cn } from '@/lib/utils';
import type { Receipt, SharedFile } from '../../packages/protocol/remote.js';
import { MAX_FILE } from '../../packages/protocol/index.js';
import { FilePicker } from './FilePicker';
import { useFleet } from './fleet';
import { message, type Session } from './types';

type FileItem = { name: string; size: number; path?: string; owner?: string; image?: boolean };
type Listing = { temp: Receipt[]; outbox: FileItem[]; export_dir: string };
type Scope = 'all' | 'shared' | 'temp' | 'outbox';

const bytes = (n: number) =>
  n < 1024 ? n + ' B' : n < 1048576 ? (n / 1024).toFixed(1) + ' KiB' : (n / 1048576).toFixed(1) + ' MiB';

const imageExt = /\.(png|jpe?g|webp|gif|svg|bmp|avif)$/i;
const archiveExt = /\.(zip|tar|gz|tgz|bz2|xz|7z|rar)$/i;
const codeExt = /\.(ts|tsx|js|jsx|mjs|cjs|py|go|rs|java|c|cc|cpp|h|sh|json|ya?ml|toml|html|css|sql)$/i;
const textExt = /\.(md|txt|pdf|docx?|csv|log|rtf)$/i;

function fileMeta(file: FileItem) {
  const dot = file.name.lastIndexOf('.');
  const ext = dot > 0 && dot < file.name.length - 1 ? file.name.slice(dot + 1).toUpperCase() : '';
  if (file.image || imageExt.test(file.name)) {
    return {
      icon: ImageIcon,
      tone: 'bg-secondary/80 text-accent-foreground',
      ext,
    };
  }
  if (archiveExt.test(file.name)) {
    return {
      icon: FileArchive,
      tone: 'bg-amber-500/12 text-amber-800',
      ext,
    };
  }
  if (codeExt.test(file.name)) {
    return {
      icon: FileCode2,
      tone: 'bg-muted text-foreground/75',
      ext,
    };
  }
  if (textExt.test(file.name)) {
    return {
      icon: FileText,
      tone: 'bg-muted text-muted-foreground',
      ext,
    };
  }
  return {
    icon: FileIcon,
    tone: 'bg-muted text-muted-foreground',
    ext,
  };
}

function save(name: string, data: Uint8Array<ArrayBuffer>) {
  const a = document.createElement('a');
  a.href = URL.createObjectURL(new Blob([data]));
  a.download = name;
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 30000);
}

function FileSection({
  id,
  icon: Icon,
  title,
  description,
  count,
  filteredCount,
  action,
  banner,
  empty,
  compactList,
  children,
}: {
  id: string;
  icon: LucideIcon;
  title: string;
  description: string;
  count: number;
  filteredCount: number;
  action?: ReactNode;
  banner?: ReactNode;
  empty: ReactNode;
  compactList: boolean;
  children: ReactNode[];
}) {
  return (
    <section className="overflow-hidden rounded-2xl border border-border/90 bg-card shadow-2xs">
      <div className="flex flex-wrap items-center justify-between gap-3 border-b border-border/70 bg-muted/35 px-4 py-3 sm:px-5">
        <div className="flex min-w-0 items-center gap-3">
          <span
            aria-hidden="true"
            className="flex size-8 shrink-0 items-center justify-center rounded-lg bg-secondary/75 text-accent-foreground"
          >
            <Icon className="size-4" />
          </span>
          <div className="min-w-0">
            <div className="flex items-center gap-2">
              <h3 className="text-sm font-semibold text-foreground sm:text-[15px]">{title}</h3>
              <span className="rounded-full bg-background px-2 py-0.5 text-[11px] font-medium text-muted-foreground ring-1 ring-border/80 tabular-nums">
                {filteredCount !== count ? `${filteredCount}/${count}` : count}
              </span>
            </div>
            <p className="truncate text-xs text-muted-foreground">{description}</p>
          </div>
        </div>
        {action && <div className="shrink-0">{action}</div>}
      </div>
      {banner}
      <div
        id={id}
        className={cn(
          'divide-y divide-border/60',
          compactList && children.length > 0 && 'max-h-[22rem] overflow-y-auto overscroll-contain',
        )}
      >
        {children.length ? children : empty}
      </div>
    </section>
  );
}

function EmptyNotice({ icon: Icon = FolderOpen, children }: { icon?: LucideIcon; children: ReactNode }) {
  return (
    <div className="flex items-center justify-center gap-2 px-4 py-7 text-center text-sm text-muted-foreground">
      <Icon aria-hidden="true" className="size-4 shrink-0 opacity-70" />
      <span>{children}</span>
    </div>
  );
}

function FileRow({ file, children }: { file: FileItem; children: ReactNode }) {
  const { icon: Icon, tone, ext } = fileMeta(file);
  return (
    <div className="fileRow flex flex-col gap-2.5 px-4 py-3 transition-colors hover:bg-muted/35 sm:flex-row sm:items-center sm:justify-between sm:gap-4 sm:px-5">
      <div title={file.path || file.name} className="flex min-w-0 flex-1 items-center gap-3">
        <span
          aria-hidden="true"
          className={cn('flex size-9 shrink-0 items-center justify-center rounded-lg', tone)}
        >
          <Icon className="size-4" />
        </span>
        <div className="min-w-0 flex-1">
          <span className="block truncate text-sm font-medium text-foreground" title={file.name}>
            {file.name}
          </span>
          <div className="mt-0.5 flex flex-wrap items-center gap-x-1.5 gap-y-0.5 text-xs text-muted-foreground">
            <span className="tabular-nums">{bytes(file.size)}</span>
            {ext && (
              <>
                <span aria-hidden="true">·</span>
                <span className="font-mono text-[11px]">{ext}</span>
              </>
            )}
            {file.owner && (
              <>
                <span aria-hidden="true">·</span>
                <span className="truncate">上传者 {file.owner}</span>
              </>
            )}
          </div>
        </div>
      </div>
      <div className="flex shrink-0 flex-wrap items-center gap-1.5 pl-12 max-[380px]:pl-0 sm:pl-0">
        {children}
      </div>
    </div>
  );
}

function ForwardButton({ disabled, onClick }: { disabled?: boolean; onClick: () => void }) {
  return (
    <Tooltip>
      <TooltipTrigger asChild>
        <Button
          type="button"
          size="icon-sm"
          variant="ghost"
          className="text-muted-foreground hover:text-foreground"
          aria-label="转发到设备"
          disabled={disabled}
          onClick={onClick}
        >
          <Forward aria-hidden="true" />
        </Button>
      </TooltipTrigger>
      <TooltipContent side="bottom">转发到设备</TooltipContent>
    </Tooltip>
  );
}

export function Files({
  session,
  displayName,
  attach,
  nonDefaultWorkspace = false,
}: {
  session: Session;
  displayName: string;
  attach: (receipt: Receipt) => void;
  nonDefaultWorkspace?: boolean;
}) {
  const { remote, target, available, toast } = session;
  const { openPanel } = useFleet();
  const [shared, setShared] = useState<SharedFile[]>([]);
  const [listing, setListing] = useState<Listing>();
  const [revision, setRevision] = useState(0);
  const [status, setStatus] = useState('');
  const [uploading, setUploading] = useState(false);
  const [busyKey, setBusyKey] = useState('');
  const [query, setQuery] = useState('');
  const [scope, setScope] = useState<Scope>('all');

  function refresh() {
    setRevision((n) => n + 1);
  }
  function act(key: string, change: () => Promise<void>) {
    return () => {
      if (busyKey) return;
      setBusyKey(key);
      change()
        .catch((e) => toast(message(e)))
        .finally(() => setBusyKey((current) => (current === key ? '' : current)));
    };
  }
  useEffect(() => {
    let current = true;
    remote
      .listShared()
      .then((files) => {
        if (current) setShared(files);
      })
      .catch((e) => {
        if (current) toast(message(e));
      });
    if (available) {
      remote
        .peer<Listing>(target, 'file.list')
        .then((files) => {
          if (current) setListing(files);
        })
        .catch((e) => {
          if (current) toast(message(e));
        });
    } else setListing(undefined);
    return () => {
      current = false;
    };
  }, [available, remote, target, toast, revision]);

  async function upload(files: File[], share: boolean) {
    if (!files.length || uploading) return;
    setUploading(true);
    try {
      for (const file of files) {
        if (!file.size || file.size > MAX_FILE) throw Error('文件须在 1 B 到 64 MiB 之间');
        const raw = new Uint8Array(await file.arrayBuffer());
        const progress = (p: number) => setStatus(file.name + ' · ' + Math.round(p * 100) + '%');
        if (share) await remote.publish(file.name, raw, progress);
        else await remote.send(target, file.name, raw, progress);
      }
      setStatus(share ? '已加入加密共享库' : '文件已校验并保存到 ' + displayName);
    } catch (error) {
      setStatus('传输未完成');
      toast(message(error));
    } finally {
      setUploading(false);
      refresh();
    }
  }
  function picker(share: boolean) {
    return (
      <FilePicker
        id={share ? 'share' : 'sendFile'}
        multiple
        size="sm"
        variant="outline"
        className="h-8 bg-background"
        disabled={uploading || (!share && !available)}
        onChange={(e) => {
          void upload(Array.from(e.target.files ?? []), share);
          e.target.value = '';
        }}
      >
        {share ? <Upload /> : <Send />}
        {share ? '加入共享库' : '发送到电脑'}
      </FilePicker>
    );
  }

  const tempFiles = listing?.temp ?? [];
  const outboxFiles = listing?.outbox ?? [];
  const needle = query.trim().toLowerCase();
  const match = (file: FileItem) => !needle || file.name.toLowerCase().includes(needle);
  const filteredShared = shared.filter(match);
  const filteredTemp = tempFiles.filter(match);
  const filteredOutbox = outboxFiles.filter(match);
  const totalCount = shared.length + tempFiles.length + outboxFiles.length;

  const filters: Array<[Scope, string, number]> = [
    ['all', '全部', totalCount],
    ['shared', '共享库', shared.length],
    ['temp', '临时目录', tempFiles.length],
    ['outbox', '发件箱', outboxFiles.length],
  ];

  const compactList = scope === 'all';
  const showSection = (name: Exclude<Scope, 'all'>) => scope === 'all' || scope === name;

  return (
    <section id="filesView" className="flex flex-col gap-4 sm:gap-5">
      <div className="flex items-start justify-between gap-3">
        <div className="min-w-0">
          <h2 className="text-lg font-semibold tracking-tight sm:text-xl">文件传输</h2>
          <p className="mt-0.5 text-xs text-muted-foreground sm:text-sm">
            管理跨设备共享文件，以及 {displayName} 上的临时文件与发件箱
          </p>
        </div>
        <Button id="refreshFiles" onClick={refresh} variant="outline" className="h-9 shrink-0">
          <RefreshCw />
          刷新
        </Button>
      </div>

      <div className="flex flex-col gap-2.5 sm:flex-row sm:items-center sm:justify-between">
        <div
          role="group"
          aria-label="筛选文件区域"
          className="flex flex-wrap items-center gap-1 rounded-xl bg-muted/70 p-1"
        >
          {filters.map(([key, label, count]) => {
            const active = scope === key;
            return (
              <button
                key={key}
                type="button"
                aria-pressed={active}
                onClick={() => setScope(key)}
                className={cn(
                  'inline-flex h-7 items-center gap-1.5 rounded-lg px-2.5 text-xs font-medium transition-colors',
                  active
                    ? 'bg-background text-foreground shadow-2xs ring-1 ring-border/70'
                    : 'text-muted-foreground hover:text-foreground',
                )}
              >
                <span>{label}</span>
                <span
                  className={cn(
                    'tabular-nums text-[11px]',
                    active ? 'text-accent-foreground' : 'text-muted-foreground/80',
                  )}
                >
                  {count}
                </span>
              </button>
            );
          })}
        </div>
        <InputGroup className="h-9 w-full bg-background sm:w-60">
          <InputGroupAddon align="inline-start">
            <Search className="size-3.5 text-muted-foreground" />
          </InputGroupAddon>
          <InputGroupInput
            aria-label="搜索文件名"
            placeholder="搜索文件名…"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            className="text-sm"
          />
          {query && (
            <InputGroupAddon align="inline-end">
              <InputGroupButton
                type="button"
                size="icon-xs"
                aria-label="清除搜索"
                onClick={() => setQuery('')}
              >
                <X />
              </InputGroupButton>
            </InputGroupAddon>
          )}
        </InputGroup>
      </div>

      <p
        id="transferState"
        role="status"
        className="rounded-xl border border-border/80 bg-muted/50 px-3.5 py-2 text-xs font-medium wrap-anywhere text-foreground empty:hidden"
      >
        {status}
      </p>

      {showSection('shared') && (
        <FileSection
          id="shared"
          icon={Library}
          title="共享库"
          description="所有已配对设备共享"
          count={shared.length}
          filteredCount={filteredShared.length}
          action={picker(true)}
          compactList={compactList}
          empty={
            <EmptyNotice>
              {needle ? `没有匹配「${query.trim()}」的共享文件` : '暂无共享文件，点击「加入共享库」上传'}
            </EmptyNotice>
          }
        >
          {filteredShared.map((f) => {
            const downloadKey = 'shared-download:' + f.id;
            const sendKey = 'shared-send:' + f.id;
            return (
              <FileRow key={f.id} file={f}>
                <Button
                  size="sm"
                  variant="outline"
                  className="bg-background"
                  disabled={!!busyKey}
                  onClick={act(downloadKey, async () =>
                    save(f.name, (await remote.readShared(f.id)).data),
                  )}
                >
                  {busyKey === downloadKey ? (
                    <LoaderCircle className="motion-safe:animate-spin" />
                  ) : (
                    <Download />
                  )}
                  下载
                </Button>
                {available && (
                  <Button
                    size="sm"
                    variant="ghost"
                    className="text-muted-foreground hover:text-foreground"
                    disabled={!!busyKey}
                    onClick={act(sendKey, async () => {
                      const { name, data } = await remote.readShared(f.id);
                      await remote.send(target, name, data);
                      toast('已校验并保存到 ' + displayName);
                      refresh();
                    })}
                  >
                    {busyKey === sendKey ? (
                      <LoaderCircle className="motion-safe:animate-spin" />
                    ) : (
                      <Send />
                    )}
                    发到电脑
                  </Button>
                )}
                {f.owner === remote.cfg.name && (
                  <AlertDialog>
                    <AlertDialogTrigger asChild>
                      <Button
                        size="sm"
                        variant="ghost"
                        disabled={!!busyKey}
                        className="text-muted-foreground hover:bg-destructive/10 hover:text-destructive"
                      >
                        <Trash2 />
                        移除
                      </Button>
                    </AlertDialogTrigger>
                    <AlertDialogContent className="max-h-[calc(100dvh-2rem)] w-[calc(100%-2rem)] overflow-y-auto">
                      <AlertDialogHeader>
                        <AlertDialogTitle>从共享库移除文件？</AlertDialogTitle>
                        <AlertDialogDescription className="wrap-anywhere">
                          移除后，所有设备都无法再从共享库下载「{f.name}」。
                        </AlertDialogDescription>
                      </AlertDialogHeader>
                      <AlertDialogFooter>
                        <AlertDialogCancel>取消</AlertDialogCancel>
                        <AlertDialogAction
                          variant="destructive"
                          onClick={act('shared-delete:' + f.id, async () => {
                            await remote.library('delete', { id: f.id });
                            refresh();
                          })}
                        >
                          确认移除
                        </AlertDialogAction>
                      </AlertDialogFooter>
                    </AlertDialogContent>
                  </AlertDialog>
                )}
              </FileRow>
            );
          })}
        </FileSection>
      )}

      {showSection('temp') && (
        <FileSection
          id="temp"
          icon={HardDrive}
          title="电脑临时目录"
          description={
            available ? `发送到 ${displayName}，可作附件` : `${displayName} 离线，连接后可查看`
          }
          count={tempFiles.length}
          filteredCount={filteredTemp.length}
          action={picker(false)}
          compactList={compactList}
          empty={
            !available ? (
              <EmptyNotice icon={MonitorOff}>{displayName} 当前离线</EmptyNotice>
            ) : (
              <EmptyNotice>
                {needle ? `没有匹配「${query.trim()}」的临时文件` : '暂无发送到此电脑的文件'}
              </EmptyNotice>
            )
          }
        >
          {filteredTemp.map((f) => (
            <FileRow key={f.id} file={f}>
              <Button size="sm" variant="outline" className="bg-background" onClick={() => attach(f)}>
                <Paperclip />
                作为附件
              </Button>
              <Button
                size="sm"
                variant="ghost"
                className="text-muted-foreground hover:text-foreground"
                onClick={act('copy:' + f.id, async () => {
                  await navigator.clipboard.writeText(f.path);
                  toast('已复制');
                })}
              >
                <Copy />
                复制路径
              </Button>
              <ForwardButton
                disabled={!available || !!busyKey}
                onClick={() => openPanel({ kind: 'file', file: f })}
              />
            </FileRow>
          ))}
        </FileSection>
      )}

      {showSection('outbox') && (
        <FileSection
          id="outbox"
          icon={FolderUp}
          title="电脑发件箱"
          description={
            available
              ? nonDefaultWorkspace
                ? `${displayName} 默认目录导出的文件（不随工作区切换）`
                : `${displayName} 导出的文件`
              : `${displayName} 离线，连接后可读取`
          }
          count={outboxFiles.length}
          filteredCount={filteredOutbox.length}
          compactList={compactList}
          banner={
            <div className="flex items-center justify-between gap-2 border-b border-border/60 bg-muted/20 px-4 py-2 sm:px-5">
              <code
                id="outpath"
                title={listing?.export_dir}
                className="min-w-0 truncate font-mono text-xs text-muted-foreground"
              >
                {listing?.export_dir ?? (available ? '正在读取目录…' : '电脑离线')}
              </code>
              {listing?.export_dir && (
                <Button
                  type="button"
                  size="xs"
                  variant="ghost"
                  className="shrink-0 text-muted-foreground hover:text-foreground"
                  onClick={act('copy-outpath', async () => {
                    await navigator.clipboard.writeText(listing.export_dir);
                    toast('已复制目录路径');
                  })}
                >
                  <Copy />
                  复制目录
                </Button>
              )}
            </div>
          }
          empty={
            !available ? (
              <EmptyNotice icon={MonitorOff}>{displayName} 当前离线</EmptyNotice>
            ) : (
              <EmptyNotice>
                {needle ? `没有匹配「${query.trim()}」的发件箱文件` : '发件箱暂无文件'}
              </EmptyNotice>
            )
          }
        >
          {filteredOutbox.map((f) => {
            const downloadKey = 'outbox-download:' + f.name;
            const shareKey = 'outbox-share:' + f.name;
            return (
              <FileRow key={f.name} file={f}>
                <Button
                  size="sm"
                  variant="outline"
                  className="bg-background"
                  disabled={!!busyKey}
                  onClick={act(downloadKey, async () =>
                    save(f.name, await remote.fetch(target, f.name)),
                  )}
                >
                  {busyKey === downloadKey ? (
                    <LoaderCircle className="motion-safe:animate-spin" />
                  ) : (
                    <Download />
                  )}
                  下载
                </Button>
                <Button
                  size="sm"
                  variant="ghost"
                  className="text-muted-foreground hover:text-foreground"
                  disabled={!!busyKey}
                  onClick={act(shareKey, async () => {
                    await remote.publish(f.name, await remote.fetch(target, f.name));
                    toast('已加入共享库');
                    refresh();
                  })}
                >
                  {busyKey === shareKey ? (
                    <LoaderCircle className="motion-safe:animate-spin" />
                  ) : (
                    <Share2 />
                  )}
                  共享
                </Button>
                <ForwardButton
                  disabled={!available || !!busyKey}
                  onClick={() => openPanel({ kind: 'file', file: { name: f.name } })}
                />
              </FileRow>
            );
          })}
        </FileSection>
      )}
    </section>
  );
}
