import { useCallback, useEffect, useRef, useState } from 'react';
import { Dialog } from 'radix-ui';
import {
  AlertTriangle,
  Clock,
  FilePenLine,
  FolderGit2,
  Laptop,
  LoaderCircle,
  RefreshCw,
  ShieldAlert,
  ShieldCheck,
  UserRound,
  X,
} from 'lucide-react';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Separator } from '@/components/ui/separator';
import { cn } from '@/lib/utils';
import { UnknownOperation, type Remote } from '../../packages/protocol/remote.js';
import {
  bindingModeLabel,
  controlScopeLabel,
  formatExpiryRemaining,
  formatUnknownOperationHint,
  isTurnWideApproval,
  type BindingVerification,
  type LoadedApproval,
} from './control';
import {
  canAllowFileApproval,
  decideFileApproval,
  fileApprovalActionLabel,
  fileApprovalRevocationReason,
  isVerifiedFileBinding,
  loadVerifiedFileApproval,
  type FileApproval,
} from './fileApprovals';
import { useFleet } from './fleet';
import { useRevocationStatus } from './revocations';
import { message, type Device } from './types';
import { useNow } from './usageFormat';

type ReviewCardProps = {
  target: string;
  device?: Device;
  approval: FileApproval;
  stillPending: boolean;
  targetOnline: boolean;
  nowMs: number;
  loading: boolean;
  deciding: boolean;
  verification?: BindingVerification;
  loaded?: LoadedApproval;
  decideError?: string;
  unknownOp?: { id: string; text: string } | null;
  onReload: () => void;
  onDecide: (allow: boolean) => void;
  onClose?: () => void;
};

export function FileApprovalReviewCard({
  target,
  device,
  approval,
  stillPending,
  targetOnline,
  nowMs,
  loading,
  deciding,
  verification,
  loaded,
  decideError,
  unknownOp,
  onReload,
  onDecide,
  onClose,
}: ReviewCardProps) {
  const revocation = useRevocationStatus(target, approval.binding_id);
  const revokedLocally = revocation.pending || revocation.confirmed;
  const revokeReason = !revokedLocally
    ? ''
    : revocation.pending
      ? '该绑定撤销尚未确认，已禁用批准；仍可查看审批材料或拒绝。'
      : '该绑定已解除，已禁用批准；仍可查看审批材料或拒绝。';
  const deviceLabel = device?.alias ? `${device.alias} (${target})` : target;
  const expired = Number.isFinite(approval.expires_at) && approval.expires_at * 1000 <= nowMs;
  const bindingValid = isVerifiedFileBinding(approval, verification, target);
  const currentLoaded =
    loaded && loaded.id === approval.id && loaded.action_digest === approval.action_digest
      ? loaded
      : undefined;
  const allowEnabled =
    stillPending &&
    !loading &&
    !deciding &&
    !revokedLocally &&
    canAllowFileApproval(approval, verification, currentLoaded, target, targetOnline, nowMs);
  const denyEnabled =
    stillPending &&
    targetOnline &&
    !deciding &&
    !expired &&
    Boolean(currentLoaded?.action_digest || approval.action_digest);
  const turnWide = isTurnWideApproval(currentLoaded);
  const parsed = currentLoaded?.parsed;
  const verifiedBinding = bindingValid ? verification?.binding : undefined;

  const footerStatus = !stillPending
    ? '该审批已处理或已过期'
    : expired
      ? '审批已过期'
      : !targetOnline
        ? '目标设备离线'
        : revokedLocally
          ? revocation.pending
            ? '绑定撤销尚未确认，已禁用批准'
            : '绑定已解除，已禁用批准'
          : loading
            ? '正在核验绑定与审批材料…'
            : !bindingValid
              ? '绑定未通过核验，不可批准'
              : allowEnabled
                ? '绑定与摘要已校验，可决定'
                : '完整材料核验通过后可批准';

  return (
    <section
      id="fileApprovalCard"
      data-file-approval-id={approval.id}
      data-file-approval-target={target}
      data-file-approval-digest={approval.action_digest}
      className="flex min-h-0 flex-1 flex-col overflow-hidden"
    >
      {/* Header */}
      <div className="flex shrink-0 items-start justify-between gap-2 border-b border-border/80 bg-amber-50/65 px-4 py-3 sm:px-5">
        <div className="min-w-0 flex-1 space-y-1">
          <div className="flex flex-wrap items-center gap-1.5">
            <FilePenLine className="size-4 shrink-0 text-amber-800" aria-hidden="true" />
            <h2 className="truncate text-sm font-semibold text-foreground sm:text-base">
              {fileApprovalActionLabel(approval.action)}
            </h2>
            <Badge
              variant="secondary"
              className="h-5 shrink-0 border border-amber-600/25 bg-amber-500/15 px-1.5 text-[10px] text-amber-900"
            >
              独立文件审批
            </Badge>
          </div>
          <div className="flex flex-wrap items-center gap-x-2.5 gap-y-0.5 text-xs text-muted-foreground">
            <span className="inline-flex min-w-0 items-center gap-1 font-medium text-foreground/85">
              <Laptop className="size-3 shrink-0" aria-hidden="true" />
              <span className="truncate">{deviceLabel}</span>
            </span>
            <code className="font-mono text-[11px]">{approval.action}</code>
            <code className="font-mono text-[11px]" title={approval.action_digest}>
              摘要 {approval.action_digest.slice(0, 12)}
            </code>
            <span className="inline-flex items-center gap-1 tabular-nums">
              <Clock className="size-3 shrink-0" aria-hidden="true" />
              {formatExpiryRemaining(approval.expires_at, nowMs)}
            </span>
          </div>
        </div>
        <div className="flex shrink-0 items-center gap-1">
          <Button
            type="button"
            variant="ghost"
            size="icon-sm"
            aria-label="重新核验审批材料"
            disabled={loading || deciding || !targetOnline || !stillPending}
            onClick={onReload}
          >
            <RefreshCw className={cn('size-3.5', loading && 'motion-safe:animate-spin')} />
          </Button>
          {onClose && (
            <Button
              type="button"
              variant="ghost"
              size="icon-sm"
              aria-label="关闭文件审批"
              onClick={onClose}
            >
              <X className="size-4" />
            </Button>
          )}
        </div>
      </div>

      {/* Scrollable Body */}
      <div className="min-h-0 flex-1 space-y-3 overflow-y-auto overscroll-contain px-4 py-3.5 text-xs sm:px-5">
        {!targetOnline && (
          <div
            role="status"
            className="flex items-start gap-2 rounded-xl border border-amber-600/30 bg-amber-50 px-3 py-2 text-amber-900"
          >
            <AlertTriangle className="mt-0.5 size-3.5 shrink-0" aria-hidden="true" />
            <span>目标设备离线，恢复在线后可加载完整审批材料并确认。</span>
          </div>
        )}

        {!stillPending && (
          <div
            role="status"
            data-file-approval-settled="true"
            className="flex items-start gap-2 rounded-xl border border-border bg-muted/60 px-3 py-2 text-muted-foreground"
          >
            <AlertTriangle className="mt-0.5 size-3.5 shrink-0" aria-hidden="true" />
            <span>该文件审批已由其他终端处理或已过期，无需重复操作。</span>
          </div>
        )}

        {revokedLocally && (
          <div
            role="alert"
            data-file-approval-revoked={revocation.pending ? 'pending' : 'confirmed'}
            className={cn(
              'flex items-start gap-2 rounded-xl border px-3 py-2',
              revocation.pending
                ? 'border-amber-600/35 bg-amber-50 text-amber-950'
                : 'border-destructive/30 bg-destructive/8 text-destructive',
            )}
          >
            <ShieldAlert
              className={cn('mt-0.5 size-3.5 shrink-0', revocation.pending && 'text-amber-700')}
              aria-hidden="true"
            />
            <span className="wrap-anywhere">{revokeReason}</span>
          </div>
        )}

        {unknownOp && (
          <div
            role="alert"
            data-file-approval-unknown-op={unknownOp.id}
            className="flex items-start gap-2 rounded-xl border border-amber-600/35 bg-amber-50 px-3 py-2 text-amber-950"
          >
            <AlertTriangle className="mt-0.5 size-3.5 shrink-0 text-amber-700" aria-hidden="true" />
            <span className="wrap-anywhere">{unknownOp.text}</span>
          </div>
        )}

        {decideError && (
          <div
            role="alert"
            data-file-approval-decide-error="true"
            className="rounded-xl border border-destructive/30 bg-destructive/8 px-3 py-2 text-destructive wrap-anywhere"
          >
            {decideError}
          </div>
        )}

        {/* Binding Verification Summary */}
        <div
          data-file-binding-status={verification?.status ?? 'verifying'}
          className="rounded-xl border border-border/80 bg-muted/35 p-3"
        >
          {loading && !verification ? (
            <div className="flex items-center gap-2 text-muted-foreground">
              <LoaderCircle className="size-3.5 shrink-0 motion-safe:animate-spin" />
              <span>正在向目标设备核验绑定状态…</span>
            </div>
          ) : verifiedBinding ? (
            <div className="space-y-1.5">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <span className="inline-flex items-center gap-1.5 font-medium text-emerald-800">
                  <ShieldCheck className="size-3.5 shrink-0" aria-hidden="true" />
                  目标设备绑定已核验
                </span>
                <Badge variant="secondary" className="h-5 px-1.5 text-[10px]">
                  {bindingModeLabel(verifiedBinding)} · {controlScopeLabel(verifiedBinding.control_mode)}
                </Badge>
              </div>
              <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-[11px] text-muted-foreground">
                <span className="inline-flex min-w-0 items-center gap-1 font-mono">
                  <FolderGit2 className="size-3 shrink-0" aria-hidden="true" />
                  <span className="truncate" title={verifiedBinding.workspace}>
                    {verifiedBinding.workspace}
                  </span>
                </span>
                {verifiedBinding.system_user && (
                  <span className="inline-flex items-center gap-1">
                    <UserRound className="size-3 shrink-0" aria-hidden="true" />
                    {verifiedBinding.system_user}
                  </span>
                )}
                {verifiedBinding.orchestrator && <span>来源 {verifiedBinding.orchestrator}</span>}
              </div>
              {verifiedBinding.goal && (
                <p className="text-[11px] text-foreground/85 wrap-anywhere">
                  目标说明：{verifiedBinding.goal}
                </p>
              )}
              <p className="text-[11px] text-muted-foreground">
                独立文件操作无关联任务，任意已登录可信 Web 账号均可完成核验并决定。
              </p>
            </div>
          ) : verification?.status === 'invalid' || verification?.status === 'offline' ? (
            <div className="flex flex-wrap items-center justify-between gap-2 text-destructive">
              <span className="wrap-anywhere">
                {verification.reason || '绑定核验未通过，已禁用批准'}
              </span>
              {targetOnline && stillPending && (
                <Button type="button" size="xs" variant="outline" onClick={onReload}>
                  重试核验
                </Button>
              )}
            </div>
          ) : (
            <div className="flex items-center gap-2 text-muted-foreground">
              <LoaderCircle className="size-3.5 shrink-0 motion-safe:animate-spin" />
              <span>等待目标设备返回绑定核验结果…</span>
            </div>
          )}
        </div>

        {turnWide && (
          <div
            data-turn-wide-approval="true"
            className="flex items-start gap-1.5 rounded-xl border border-destructive/35 bg-destructive/8 px-3 py-2 text-destructive"
          >
            <ShieldAlert className="mt-0.5 size-3.5 shrink-0" aria-hidden="true" />
            <span>此申请涉及整轮权限授权，仅限本人核对后决定，请确认范围与结束条件。</span>
          </div>
        )}

        {/* Approval Material */}
        {loading && !currentLoaded && (
          <div className="flex items-center gap-2 py-4 text-muted-foreground">
            <LoaderCircle className="size-3.5 shrink-0 motion-safe:animate-spin" />
            <span>正在经端到端加密分页读取完整审批材料并校验 SHA-256 摘要…</span>
          </div>
        )}

        {!loading && currentLoaded?.error && (
          <div
            role="alert"
            data-file-approval-error="true"
            className="space-y-2 rounded-xl border border-destructive/30 bg-destructive/8 p-3 text-destructive"
          >
            <p className="font-medium wrap-anywhere">{currentLoaded.error}</p>
            {targetOnline && stillPending && (
              <Button type="button" size="xs" variant="outline" onClick={onReload}>
                重新加载核对
              </Button>
            )}
          </div>
        )}

        {!loading && currentLoaded?.complete && parsed && (
          <div className="space-y-2">
            {currentLoaded.pages > 1 && (
              <p className="text-[11px] text-emerald-800">
                已完整加载 {currentLoaded.pages} 页审批材料并完成摘要校验。
              </p>
            )}
            <div className="space-y-2 rounded-xl border border-border/80 bg-muted/35 p-3">
              {Object.entries(parsed).map(([key, value]) => (
                <div key={key} className="space-y-0.5">
                  <div className="font-mono text-[10px] font-semibold text-muted-foreground">{key}</div>
                  <pre
                    dir="ltr"
                    className="max-h-56 overflow-auto overscroll-contain rounded-lg bg-background px-2.5 py-1.5 font-mono text-[11px] leading-5 whitespace-pre-wrap wrap-anywhere text-foreground"
                  >
                    {typeof value === 'string' ? value : JSON.stringify(value, null, 2)}
                  </pre>
                </div>
              ))}
            </div>
          </div>
        )}
      </div>

      <Separator />

      {/* Footer */}
      <div className="flex shrink-0 flex-col-reverse gap-2 bg-background px-4 py-3 sm:flex-row sm:items-center sm:justify-between sm:px-5">
        <span className="text-[11px] text-muted-foreground">{footerStatus}</span>
        <div className="flex shrink-0 items-center justify-end gap-2">
          <Button
            type="button"
            data-file-approval-deny={approval.id}
            variant="outline"
            size="sm"
            disabled={!denyEnabled}
            onClick={() => onDecide(false)}
          >
            拒绝
          </Button>
          <Button
            type="button"
            data-file-approval-allow={approval.id}
            size="sm"
            disabled={!allowEnabled}
            onClick={() => {
              if (!allowEnabled) return;
              onDecide(true);
            }}
          >
            {deciding && <LoaderCircle className="size-3.5 motion-safe:animate-spin" />}
            允许本次
          </Button>
        </div>
      </div>
    </section>
  );
}

function FileApprovalDialogBody({
  target,
  device,
  approval,
  stillPending,
  targetOnline,
  remote,
  onDecided,
  onRefreshStatus,
  onClose,
}: {
  target: string;
  device?: Device;
  approval: FileApproval;
  stillPending: boolean;
  targetOnline: boolean;
  remote: Pick<Remote, 'peer' | 'mutate'>;
  onDecided: () => void;
  onRefreshStatus: () => void;
  onClose: () => void;
}) {
  const nowMs = useNow(5_000);
  const revocation = useRevocationStatus(target, approval.binding_id);
  const [loading, setLoading] = useState(false);
  const [verification, setVerification] = useState<BindingVerification>();
  const [loaded, setLoaded] = useState<LoadedApproval>();
  const [deciding, setDeciding] = useState(false);
  const [decideError, setDecideError] = useState('');
  const [unknownOp, setUnknownOp] = useState<{ id: string; text: string } | null>(null);
  const reqRef = useRef({ seq: 0 });
  const decideRef = useRef({ seq: 0 });

  useEffect(() => {
    const decideTracker = decideRef.current;
    return () => {
      decideTracker.seq += 1;
    };
  }, []);

  const loadAll = useCallback(async () => {
    if (!targetOnline || !stillPending) return;
    const tracker = reqRef.current;
    const seq = ++tracker.seq;
    setLoading(true);
    setDecideError('');
    try {
      const result = await loadVerifiedFileApproval(remote, target, approval);
      if (tracker.seq !== seq) return;
      setVerification(result.verification);
      setLoaded(result.loaded);
    } catch (error) {
      if (tracker.seq !== seq) return;
      setLoaded({
        id: approval.id,
        action_digest: approval.action_digest,
        rawText: '',
        pages: 0,
        complete: false,
        error: message(error),
      });
    } finally {
      if (tracker.seq === seq) setLoading(false);
    }
  }, [remote, target, approval, targetOnline, stillPending]);

  useEffect(() => {
    if (!targetOnline || !stillPending) return;
    const tracker = reqRef.current;
    const timer = window.setTimeout(() => {
      void loadAll();
    }, 0);
    return () => {
      window.clearTimeout(timer);
      tracker.seq += 1;
    };
  }, [loadAll, targetOnline, stillPending]);

  async function handleDecide(allow: boolean) {
    if (deciding || !targetOnline || !stillPending) return;
    if (allow) {
      const revokeReason = fileApprovalRevocationReason(target, approval.binding_id);
      if (revokeReason || revocation.pending || revocation.confirmed) {
        setDecideError(
          revokeReason ||
            (revocation.pending
              ? '该绑定撤销尚未确认，已禁用批准；仍可查看审批材料或拒绝。'
              : '该绑定已解除，已禁用批准；仍可查看审批材料或拒绝。'),
        );
        return;
      }
    }
    const tracker = decideRef.current;
    const seq = ++tracker.seq;
    setDeciding(true);
    setDecideError('');
    setUnknownOp(null);
    try {
      await decideFileApproval({
        remote,
        target,
        approval,
        verification,
        loaded,
        targetOnline,
        allow,
        nowMs: Date.now(),
      });
      onRefreshStatus();
      if (tracker.seq !== seq) return;
      onDecided();
    } catch (error) {
      onRefreshStatus();
      if (tracker.seq !== seq) return;
      if (error instanceof UnknownOperation) {
        setUnknownOp({ id: error.operation_id, text: formatUnknownOperationHint(error) });
      } else {
        setDecideError(message(error));
      }
    } finally {
      if (tracker.seq === seq) setDeciding(false);
    }
  }

  return (
    <FileApprovalReviewCard
      target={target}
      device={device}
      approval={approval}
      stillPending={stillPending}
      targetOnline={targetOnline}
      nowMs={nowMs}
      loading={loading}
      deciding={deciding}
      verification={verification}
      loaded={loaded}
      decideError={decideError}
      unknownOp={unknownOp}
      onReload={() => void loadAll()}
      onDecide={(allow) => void handleDecide(allow)}
      onClose={onClose}
    />
  );
}

export function FileApprovalDialog() {
  const fleet = useFleet();
  const { devices, connected, remote, status, activeFileApproval, closeFileApproval, refreshStatus } =
    fleet;

  const active = activeFileApproval ?? null;
  const targetDevice = active ? devices.find((d) => d.name === active.target) : undefined;
  const targetOnline = Boolean(active && connected && targetDevice?.online);
  const targetStatus = active ? status(active.target) : undefined;
  const stillPending = active
    ? targetStatus?.file_approvals
      ? targetStatus.file_approvals.some((item) => item.id === active.approval.id)
      : true
    : false;

  return (
    <Dialog.Root
      open={active !== null}
      onOpenChange={(next) => {
        if (!next && active) {
          closeFileApproval?.({ target: active.target, id: active.approval.id });
        }
      }}
    >
      <Dialog.Portal>
        <Dialog.Overlay className="fixed inset-0 z-[60] bg-black/25 duration-100 supports-backdrop-filter:backdrop-blur-[2px] data-open:animate-in data-open:fade-in-0 data-closed:animate-out data-closed:fade-out-0" />
        <Dialog.Content
          aria-describedby="fileApprovalDialogDesc"
          className="fixed top-[max(1rem,5dvh)] left-1/2 z-[60] flex max-h-[calc(100dvh_-_max(1rem,5dvh)_-_1rem)] w-[min(40rem,calc(100vw-1rem))] -translate-x-1/2 flex-col overflow-hidden rounded-2xl border border-border bg-popover text-popover-foreground shadow-[0_20px_50px_-14px_rgba(19,47,40,0.28),0_4px_14px_rgba(19,47,40,0.08)] duration-100 outline-none data-open:animate-in data-open:fade-in-0 data-open:zoom-in-95 data-closed:animate-out data-closed:fade-out-0 data-closed:zoom-out-95"
        >
          <Dialog.Title className="sr-only">
            {active ? `${fileApprovalActionLabel(active.approval.action)}审批` : '文件操作审批'}
          </Dialog.Title>
          <Dialog.Description id="fileApprovalDialogDesc" className="sr-only">
            核验目标设备绑定状态与完整审批材料 SHA-256 摘要后决定是否允许本次文件操作。
          </Dialog.Description>
          {active && (
            <FileApprovalDialogBody
              key={`${active.target}:${active.approval.id}:${active.approval.action_digest}`}
              target={active.target}
              device={targetDevice}
              approval={active.approval}
              stillPending={stillPending}
              targetOnline={targetOnline}
              remote={remote}
              onDecided={() => closeFileApproval?.({ target: active.target, id: active.approval.id })}
              onRefreshStatus={() => void refreshStatus?.(active.target)}
              onClose={() => closeFileApproval?.({ target: active.target, id: active.approval.id })}
            />
          )}
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  );
}
