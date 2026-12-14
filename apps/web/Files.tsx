import { useEffect, useState, type ReactNode } from 'react';
import {
  Copy,
  Download,
  FileIcon,
  FolderUp,
  HardDrive,
  Library,
  Paperclip,
  RefreshCw,
  Send,
  Share2,
  Trash2,
  Upload,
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
import { Separator } from '@/components/ui/separator';
import type { Receipt, SharedFile } from '../../packages/protocol/remote.js';
import { MAX_FILE } from '../../packages/protocol/index.js';
import { FilePicker } from './FilePicker';
import { message, type Session } from './types';

type FileItem = { name: string; size: number; path?: string; owner?: string };
type Listing = { temp: Receipt[]; outbox: FileItem[]; export_dir: string };
const bytes = (n: number) =>
  n < 1024 ? n + ' B' : n < 1048576 ? (n / 1024).toFixed(1) + ' KiB' : (n / 1048576).toFixed(1) + ' MiB';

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
  action,
  children,
}: {
  id: string;
  icon: LucideIcon;
  title: string;
  action?: ReactNode;
  children: ReactNode[];
}) {
  return (
    <section className="mt-6">
      <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
        <h3 className="flex items-center gap-2 text-sm font-semibold sm:text-base">
          <Icon className="size-4" />
          {title}
        </h3>
        {action}
      </div>
      <Separator />
      <div id={id} className="divide-y">
        {children.length ? children : <p className="py-4 text-sm text-muted-foreground">暂无文件</p>}
      </div>
    </section>
  );
}

function FileRow({ file, children }: { file: FileItem; children: ReactNode }) {
  return (
    <div className="fileRow flex flex-col gap-2 py-3 sm:flex-row sm:items-center sm:justify-between">
      <div title={file.path} className="flex min-w-0 items-center gap-2">
        <FileIcon className="size-4 shrink-0 text-muted-foreground" />
        <span className="truncate text-sm font-medium" title={file.name}>
          {file.name}
        </span>
        <small className="ml-auto max-w-1/2 truncate text-xs text-muted-foreground sm:ml-1">
          {bytes(file.size)}
          {file.owner && ' · ' + file.owner}
        </small>
      </div>
      <div className="flex shrink-0 flex-wrap gap-1.5">{children}</div>
    </div>
  );
}

export function Files({
  session,
  displayName,
  attach,
}: {
  session: Session;
  displayName: string;
  attach: (receipt: Receipt) => void;
}) {
  const { remote, target, available, toast } = session;
  const [shared, setShared] = useState<SharedFile[]>([]);
  const [listing, setListing] = useState<Listing>();
  const [revision, setRevision] = useState(0);
  const [status, setStatus] = useState('');
  const [uploading, setUploading] = useState(false);
  function refresh() {
    setRevision((n) => n + 1);
  }
  function act(change: () => Promise<void>) {
    return () => change().catch((e) => toast(message(e)));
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
        variant="outline"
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

  return (
    <section id="filesView">
      <div className="flex items-center justify-between gap-3">
        <h2 className="text-lg font-semibold tracking-tight sm:text-xl">文件传输</h2>
        <Button id="refreshFiles" onClick={refresh} variant="outline">
          <RefreshCw />
          刷新
        </Button>
      </div>
      <p
        id="transferState"
        role="status"
        className="mt-2 text-sm wrap-anywhere text-muted-foreground empty:hidden"
      >
        {status}
      </p>
      <FileSection id="shared" icon={Library} title="共享库" action={picker(true)}>
        {shared.map((f) => (
          <FileRow key={f.id} file={f}>
            <Button
              variant="secondary"
              onClick={act(async () => save(f.name, (await remote.readShared(f.id)).data))}
            >
              <Download />
              下载
            </Button>
            {available && (
              <Button
                variant="secondary"
                onClick={act(async () => {
                  const { name, data } = await remote.readShared(f.id);
                  await remote.send(target, name, data);
                  toast('已校验并保存到 ' + displayName);
                  refresh();
                })}
              >
                <Send />
                发到电脑
              </Button>
            )}
            {f.owner === remote.cfg.name && (
              <AlertDialog>
                <AlertDialogTrigger asChild>
                  <Button variant="ghost" className="text-destructive hover:text-destructive">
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
                      onClick={act(async () => {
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
        ))}
      </FileSection>
      <FileSection id="temp" icon={HardDrive} title="电脑临时目录" action={picker(false)}>
        {(listing?.temp ?? []).map((f) => (
          <FileRow key={f.id} file={f}>
            <Button
              variant="secondary"
              onClick={act(async () => {
                await navigator.clipboard.writeText(f.path);
                toast('已复制');
              })}
            >
              <Copy />
              复制路径
            </Button>
            <Button variant="secondary" onClick={() => attach(f)}>
              <Paperclip />
              作为附件
            </Button>
          </FileRow>
        ))}
      </FileSection>
      <FileSection
        id="outbox"
        icon={FolderUp}
        title="电脑发件箱"
        action={
          <code className="text-xs wrap-anywhere text-muted-foreground" id="outpath">
            {listing?.export_dir ?? (available ? '正在读取…' : '电脑离线')}
          </code>
        }
      >
        {(listing?.outbox ?? []).map((f) => (
          <FileRow key={f.name} file={f}>
            <Button
              variant="secondary"
              onClick={act(async () => save(f.name, await remote.fetch(target, f.name)))}
            >
              <Download />
              下载
            </Button>
            <Button
              variant="secondary"
              onClick={act(async () => {
                await remote.publish(f.name, await remote.fetch(target, f.name));
                toast('已加入共享库');
                refresh();
              })}
            >
              <Share2 />
              共享
            </Button>
          </FileRow>
        ))}
      </FileSection>
    </section>
  );
}
