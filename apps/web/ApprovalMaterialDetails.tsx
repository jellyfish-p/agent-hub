import {
  ArrowRight,
  ChevronRight,
  FileCode2,
  FileDiff,
  Folder,
  SquareTerminal,
  Trash2,
} from 'lucide-react';
import { Badge } from '@/components/ui/badge';

type RecordObject = Record<string, unknown>;

function asRecord(value: unknown): RecordObject | undefined {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as RecordObject)
    : undefined;
}

function asString(value: unknown): string {
  return typeof value === 'string' ? value : '';
}

function asEditList(value: unknown): Array<{ old_text: string; new_text: string }> {
  if (!Array.isArray(value)) return [];
  return value
    .map((item) => asRecord(item))
    .filter((item): item is RecordObject => Boolean(item))
    .map((item) => ({
      old_text: asString(item.old_text),
      new_text: asString(item.new_text),
    }));
}

export function ApprovalMaterialDetails({
  action,
  parsed,
  compact = false,
}: {
  action?: string;
  parsed: RecordObject;
  compact?: boolean;
}) {
  const effectiveAction = asString(parsed.action) || action || '';
  const params = asRecord(parsed.parameters);
  const goal = asString(parsed.goal);
  const workspace = asString(parsed.workspace);
  const maxPreHeight = compact ? 'max-h-40' : 'max-h-56';

  const renderStructured = () => {
    if (!params) return null;

    if (effectiveAction === 'remote.edit') {
      const path = asString(params.path) || asString(params.requested_path);
      const edits = asEditList(params.edits);
      return (
        <div
          data-approval-preview="remote.edit"
          className="space-y-2 rounded-xl border border-border/80 bg-muted/30 p-2.5"
        >
          <div className="flex flex-wrap items-center gap-1.5 text-[11px]">
            <FileDiff className="size-3.5 shrink-0 text-accent-foreground" aria-hidden="true" />
            <code className="min-w-0 flex-1 font-mono font-semibold break-all text-foreground">
              {path}
            </code>
            <Badge variant="secondary" className="h-5 px-1.5 text-[10px]">
              {edits.length} 处替换
            </Badge>
          </div>
          <div className="space-y-1.5">
            {edits.map((edit, idx) => (
              <div
                key={idx}
                className="overflow-hidden rounded-lg border border-border/75 bg-background font-mono text-[11px] leading-5"
              >
                {edit.old_text && (
                  <pre
                    dir="ltr"
                    className="max-h-28 overflow-auto border-b border-border/60 bg-destructive/8 px-2 py-1 whitespace-pre-wrap wrap-anywhere text-destructive"
                  >
                    {'- ' + edit.old_text.replaceAll('\n', '\n- ')}
                  </pre>
                )}
                <pre
                  dir="ltr"
                  className="max-h-28 overflow-auto bg-emerald-500/10 px-2 py-1 whitespace-pre-wrap wrap-anywhere text-emerald-950 dark:text-emerald-200"
                >
                  {'+ ' + edit.new_text.replaceAll('\n', '\n+ ')}
                </pre>
              </div>
            ))}
          </div>
        </div>
      );
    }

    if (effectiveAction === 'remote.write') {
      const path = asString(params.path) || asString(params.requested_path);
      const content = asString(params.content);
      const isOverwrite = Boolean(params.expected_sha256);
      const mkdir = params.mkdir === true;
      return (
        <div
          data-approval-preview="remote.write"
          className="space-y-2 rounded-xl border border-border/80 bg-muted/30 p-2.5"
        >
          <div className="flex flex-wrap items-center gap-1.5 text-[11px]">
            <FileCode2 className="size-3.5 shrink-0 text-accent-foreground" aria-hidden="true" />
            <code className="min-w-0 flex-1 font-mono font-semibold break-all text-foreground">
              {path}
            </code>
            <Badge variant="secondary" className="h-5 px-1.5 text-[10px]">
              {isOverwrite ? '覆盖写入' : '新建文件'}
            </Badge>
            {mkdir && (
              <Badge variant="outline" className="h-5 px-1.5 text-[10px]">
                自动建目录
              </Badge>
            )}
          </div>
          <pre
            dir="ltr"
            className={`${maxPreHeight} overflow-auto overscroll-contain rounded-lg border border-border/70 bg-background px-2.5 py-1.5 font-mono text-[11px] leading-5 whitespace-pre-wrap wrap-anywhere text-foreground`}
          >
            {content || '(空文件)'}
          </pre>
        </div>
      );
    }

    if (effectiveAction === 'remote.delete') {
      const path = asString(params.path) || asString(params.requested_path);
      const emptyDir = params.allow_empty_dir === true;
      const expected = asString(params.expected_sha256);
      return (
        <div
          data-approval-preview="remote.delete"
          className="space-y-1.5 rounded-xl border border-destructive/30 bg-destructive/6 p-2.5"
        >
          <div className="flex flex-wrap items-center gap-1.5 text-[11px]">
            <Trash2 className="size-3.5 shrink-0 text-destructive" aria-hidden="true" />
            <code className="min-w-0 flex-1 font-mono font-semibold break-all text-foreground">
              {path}
            </code>
            <Badge variant="destructive" className="h-5 px-1.5 text-[10px]">
              {emptyDir ? '删除空目录' : '删除文件'}
            </Badge>
          </div>
          {expected && (
            <p className="font-mono text-[10px] text-muted-foreground">
              校验版本：{expected.slice(0, 16)}…
            </p>
          )}
        </div>
      );
    }

    if (effectiveAction === 'remote.move') {
      const from = asString(params.from) || asString(params.requested_from);
      const to = asString(params.to) || asString(params.requested_to);
      const overwrite = params.overwrite === true;
      const mkdir = params.mkdir === true;
      return (
        <div
          data-approval-preview="remote.move"
          className="space-y-1.5 rounded-xl border border-border/80 bg-muted/30 p-2.5"
        >
          <div className="flex flex-wrap items-center gap-1.5 text-[11px]">
            <Badge variant="secondary" className="h-5 px-1.5 text-[10px]">
              {overwrite ? '覆盖移动' : '移动 / 重命名'}
            </Badge>
            {mkdir && (
              <Badge variant="outline" className="h-5 px-1.5 text-[10px]">
                自动建目录
              </Badge>
            )}
          </div>
          <div className="flex flex-wrap items-center gap-1.5 rounded-lg border border-border/70 bg-background px-2.5 py-1.5 font-mono text-[11px] break-all text-foreground">
            <span className="text-muted-foreground">{from}</span>
            <ArrowRight className="size-3.5 shrink-0 text-accent-foreground" aria-hidden="true" />
            <span className="font-semibold">{to}</span>
          </div>
        </div>
      );
    }

    if (effectiveAction === 'remote.exec') {
      const argv = Array.isArray(params.argv)
        ? params.argv.filter((v): v is string => typeof v === 'string')
        : [];
      const cmdDisplay =
        argv.length >= 3 && (argv[1] === '-c' || argv[1] === '-lc') ? argv[2] : argv.join(' ');
      const cwd = asString(params.cwd);
      const loginShell = params.login_shell === true;
      const runLimit = typeof params.run_limit_sec === 'number' ? `${params.run_limit_sec}s` : undefined;
      return (
        <div
          data-approval-preview="remote.exec"
          className="space-y-1.5 rounded-xl border border-border/80 bg-muted/30 p-2.5"
        >
          <div className="flex flex-wrap items-center gap-1.5 text-[11px]">
            <SquareTerminal className="size-3.5 shrink-0 text-accent-foreground" aria-hidden="true" />
            <span className="font-medium text-foreground">执行命令</span>
            {loginShell && (
              <Badge variant="outline" className="h-5 px-1.5 text-[10px]">
                Login Shell
              </Badge>
            )}
            {runLimit && (
              <Badge variant="secondary" className="h-5 px-1.5 font-mono text-[10px]">
                上限 {runLimit}
              </Badge>
            )}
          </div>
          {cwd && (
            <div className="flex items-center gap-1 font-mono text-[11px] text-muted-foreground">
              <Folder className="size-3 shrink-0" aria-hidden="true" />
              <span className="break-all">{cwd}</span>
            </div>
          )}
          <pre
            dir="ltr"
            className={`${maxPreHeight} overflow-auto overscroll-contain rounded-lg border border-border/70 bg-background px-2.5 py-1.5 font-mono text-[11px] leading-5 whitespace-pre-wrap wrap-anywhere text-foreground`}
          >
            {cmdDisplay}
          </pre>
        </div>
      );
    }

    if (effectiveAction === 'job.input') {
      const targetJob = asString(params.id);
      const data = asString(params.data);
      const eof = params.eof === true;
      return (
        <div
          data-approval-preview="job.input"
          className="space-y-1.5 rounded-xl border border-border/80 bg-muted/30 p-2.5"
        >
          <div className="flex flex-wrap items-center gap-1.5 text-[11px]">
            <SquareTerminal className="size-3.5 shrink-0 text-accent-foreground" aria-hidden="true" />
            <span className="font-medium text-foreground">进程标准输入</span>
            {targetJob && (
              <code className="font-mono text-[10px] text-muted-foreground">
                {targetJob.slice(0, 10)}
              </code>
            )}
            {eof && (
              <Badge variant="outline" className="h-5 px-1.5 text-[10px]">
                附带 EOF
              </Badge>
            )}
          </div>
          <pre
            dir="ltr"
            className="max-h-36 overflow-auto overscroll-contain rounded-lg border border-border/70 bg-background px-2.5 py-1.5 font-mono text-[11px] leading-5 whitespace-pre-wrap wrap-anywhere text-foreground"
          >
            {data || '(仅发送 EOF 关闭标准输入)'}
          </pre>
        </div>
      );
    }

    return null;
  };

  const structured = renderStructured();

  return (
    <div className="space-y-2">
      {structured}
      {structured && (goal || workspace) && (
        <div className="flex flex-wrap items-center gap-x-3 gap-y-0.5 px-0.5 text-[11px] text-muted-foreground">
          {goal && <span className="wrap-anywhere">目标：{goal}</span>}
          {workspace && (
            <span className="font-mono break-all" title={workspace}>
              工作区：{workspace}
            </span>
          )}
        </div>
      )}
      {structured ? (
        <details className="group rounded-xl border border-border/70 bg-muted/20 text-[11px]">
          <summary className="flex cursor-pointer list-none items-center gap-1 px-2.5 py-1.5 font-medium text-muted-foreground hover:text-foreground">
            <ChevronRight className="size-3.5 shrink-0 transition-transform group-open:rotate-90" />
            <span>查看完整原始审批材料</span>
          </summary>
          <div className="space-y-1.5 border-t border-border/60 p-2.5">
            {Object.entries(parsed).map(([key, value]) => (
              <div key={key} className="space-y-0.5">
                <div className="font-mono text-[10px] font-semibold text-muted-foreground">{key}</div>
                <pre
                  dir="ltr"
                  className="max-h-40 overflow-auto overscroll-contain rounded-lg bg-background px-2 py-1 font-mono text-[11px] leading-5 whitespace-pre-wrap wrap-anywhere text-foreground"
                >
                  {typeof value === 'string' ? value : JSON.stringify(value, null, 2)}
                </pre>
              </div>
            ))}
          </div>
        </details>
      ) : (
        <div className="space-y-1.5 rounded-xl border border-border/80 bg-muted/35 p-2.5">
          {Object.entries(parsed).map(([key, value]) => (
            <div key={key} className="space-y-0.5">
              <div className="font-mono text-[10px] font-semibold text-muted-foreground">{key}</div>
              <pre
                dir="ltr"
                className={`${maxPreHeight} overflow-auto overscroll-contain rounded-lg bg-background px-2 py-1 font-mono text-[11px] leading-5 whitespace-pre-wrap wrap-anywhere text-foreground`}
              >
                {typeof value === 'string' ? value : JSON.stringify(value, null, 2)}
              </pre>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}
