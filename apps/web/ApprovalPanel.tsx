import { useCallback, useEffect, useState } from 'react';
import { LoaderCircle, RefreshCw, ShieldAlert, ShieldQuestion } from 'lucide-react';
import { Alert, AlertDescription, AlertTitle } from '@/components/ui/alert';
import { Button } from '@/components/ui/button';
import { UnknownOperation, type Remote } from '../../packages/protocol/remote.js';
import {
  canWebApproveJob,
  formatUnknownOperationHint,
  isTurnWideApproval,
  loadApprovalMaterial,
  type ApprovalPage,
  type LoadedApproval,
} from './control';
import { isRevocationConfirmed, isRevocationPending, useRevocationStatus } from './revocations';
import { message, type Binding, type Job, type Session } from './types';
import { watch } from './watch';

type Preview = { title: string; detail: string };

export function boundApprovalRevocationReason(
  target: string,
  bindingId: string | undefined,
  status?: { pending: boolean; confirmed: boolean },
): string {
  if (!target || !bindingId) return '';
  if (isRevocationPending(target, bindingId)) {
    return '该绑定撤销尚未确认，已禁用批准；仍可查看审批材料或拒绝。';
  }
  if (isRevocationConfirmed(target, bindingId)) {
    return '该绑定已解除，已禁用批准；仍可查看审批材料或拒绝。';
  }
  if (status?.pending) {
    return '该绑定撤销尚未确认，已禁用批准；仍可查看审批材料或拒绝。';
  }
  if (status?.confirmed) {
    return '该绑定已解除，已禁用批准；仍可查看审批材料或拒绝。';
  }
  return '';
}

export async function decideBoundJobApproval(params: {
  remote: Pick<Remote, 'mutate'>;
  target: string;
  approvalId: string;
  bindingId: string;
  loaded?: LoadedApproval;
  allow: boolean;
  revocation?: { pending: boolean; confirmed: boolean };
}) {
  const { remote, target, approvalId, bindingId, loaded, allow, revocation } = params;
  if (allow) {
    const blocked = boundApprovalRevocationReason(target, bindingId, revocation);
    if (blocked) throw Error(blocked);
    if (!loaded?.complete || loaded.mismatch || !loaded.action_digest) {
      throw Error('审批材料未完整核验，已禁用批准');
    }
  }
  await remote.mutate(target, 'approval.decide', {
    id: approvalId,
    action_digest: loaded?.action_digest ?? '',
    allow,
  });
}

export async function decideLegacyJobApproval(params: {
  remote: Pick<Remote, 'peer'>;
  target: string;
  jobId: string;
  approvalId: string;
  allow: boolean;
  remoteTarget?: Pick<Binding, 'target' | 'binding_id'>;
  revocation?: { pending: boolean; confirmed: boolean };
}) {
  const { remote, target, jobId, approvalId, allow, remoteTarget, revocation } = params;
  if (allow && remoteTarget?.target && remoteTarget?.binding_id) {
    const blocked = boundApprovalRevocationReason(
      remoteTarget.target,
      remoteTarget.binding_id,
      revocation,
    );
    if (blocked) throw Error(blocked);
  }
  await remote.peer(target, 'agent.approve', { id: jobId, approval_id: approvalId, allow });
}

export function ApprovalPanel({ job, session }: { job: Job; session: Session }) {
  const { remote, target, toast, available } = session;
  const { id, owner, approval_id, binding_id, remote_target } = job;
  const isBound = Boolean(binding_id);
  const revocationTarget = isBound ? target : (remote_target?.target ?? '');
  const revocationBindingId = isBound ? (binding_id ?? '') : (remote_target?.binding_id ?? '');
  const hasBindingScope = Boolean(revocationTarget && revocationBindingId);
  const revocation = useRevocationStatus(revocationTarget, revocationBindingId);
  const revokedLocally = Boolean(hasBindingScope && (revocation.pending || revocation.confirmed));
  const revokeReason = hasBindingScope
    ? boundApprovalRevocationReason(revocationTarget, revocationBindingId, revocation)
    : '';
  // Any trusted Web account may review & decide approvals for a bound or remote_target job,
  // while keeping approval.get/decide strictly for target-side binding_id jobs.
  const canAct = canWebApproveJob(job, remote.cfg.name);
  const [review, setReview] = useState<Preview>();
  const [boundLoaded, setBoundLoaded] = useState<LoadedApproval>();
  const [boundLoading, setBoundLoading] = useState(false);
  const [sending, setSending] = useState(false);

  // Legacy non-bound approval flow (unchanged behavior).
  useEffect(() => {
    if (isBound || !canAct || !available || !approval_id) return;
    return watch(async (signal) => {
      const data = await remote.peer<Preview>(target, 'agent.approval', { id, approval_id });
      if (!signal.aborted) setReview(data);
    }, toast);
  }, [isBound, id, approval_id, canAct, available, remote, target, toast]);

  // Bound job approval flow: paginate approval.get and verify action_digest across all pages.
  const loadBoundApproval = useCallback(async () => {
    if (!isBound || !available || !approval_id) return;
    setBoundLoading(true);
    try {
      const first = await remote.peer<ApprovalPage>(target, 'approval.get', { id: approval_id });
      if (!first || first.id !== approval_id || !first.action_digest) {
        setBoundLoaded({
          id: approval_id,
          action_digest: '',
          rawText: '',
          pages: 1,
          complete: false,
          error: '审批材料无效或缺少摘要，已禁用批准',
        });
        return;
      }
      const loaded = await loadApprovalMaterial(
        remote,
        target,
        { id: approval_id, action_digest: first.action_digest },
        first,
        binding_id,
      );
      setBoundLoaded(loaded);
    } catch (error) {
      setBoundLoaded({
        id: approval_id,
        action_digest: '',
        rawText: '',
        pages: 0,
        complete: false,
        error: message(error),
      });
    } finally {
      setBoundLoading(false);
    }
  }, [isBound, available, approval_id, binding_id, remote, target]);

  useEffect(() => {
    if (!isBound || !available || !approval_id) return;
    void loadBoundApproval();
  }, [isBound, available, approval_id, loadBoundApproval]);

  async function decide(allow: boolean) {
    if (sending || !available || !approval_id) return;
    if (isBound && binding_id) {
      if (allow) {
        const blocked = boundApprovalRevocationReason(target, binding_id, revocation);
        if (blocked) {
          toast(blocked);
          return;
        }
        if (!boundLoaded?.complete || boundLoaded.mismatch || !boundLoaded.action_digest) {
          toast('审批材料未完整核验，已禁用批准');
          return;
        }
      }
      setSending(true);
      try {
        await decideBoundJobApproval({
          remote,
          target,
          approvalId: approval_id,
          bindingId: binding_id,
          loaded: boundLoaded,
          allow,
          revocation,
        });
      } catch (error) {
        toast(error instanceof UnknownOperation ? formatUnknownOperationHint(error) : message(error));
        setSending(false);
      }
      return;
    }
    if (!review) return;
    if (allow && remote_target?.target && remote_target?.binding_id) {
      const blocked = boundApprovalRevocationReason(
        remote_target.target,
        remote_target.binding_id,
        revocation,
      );
      if (blocked) {
        toast(blocked);
        return;
      }
    }
    setSending(true);
    try {
      await decideLegacyJobApproval({
        remote,
        target,
        jobId: id,
        approvalId: approval_id,
        allow,
        remoteTarget: remote_target,
        revocation,
      });
    } catch (error) {
      toast(message(error));
      setSending(false);
    }
  }

  if (isBound) {
    const allowReady = Boolean(
      available &&
      !sending &&
      !boundLoading &&
      !revokedLocally &&
      boundLoaded?.complete &&
      !boundLoaded.mismatch &&
      boundLoaded.action_digest,
    );
    const turnWide = isTurnWideApproval(boundLoaded);
    return (
      <Alert id="approval" className="min-w-0 rounded-2xl border-amber-200/80 bg-amber-50/60 p-3 sm:p-4">
        <ShieldQuestion className="size-5 text-amber-800" aria-hidden="true" />
        <AlertTitle className="flex flex-wrap items-center justify-between gap-2 wrap-anywhere">
          <span>
            {!available
              ? '重新连接后可审批'
              : boundLoading
                ? '正在加载完整审批材料…'
                : '跨设备绑定操作待审批'}
          </span>
          {boundLoaded?.action_digest && (
            <code className="font-mono text-[11px] font-normal text-muted-foreground">
              摘要 {boundLoaded.action_digest.slice(0, 12)}
            </code>
          )}
        </AlertTitle>
        <AlertDescription className="col-span-full mt-2 min-w-0 space-y-2">
          {revokedLocally && (
            <p
              role="alert"
              data-bound-approval-revoked={revocation.pending ? 'pending' : 'confirmed'}
              className={
                revocation.pending
                  ? 'flex items-start gap-1.5 rounded-lg border border-amber-600/35 bg-amber-50 px-2.5 py-1.5 text-xs text-amber-950'
                  : 'flex items-start gap-1.5 rounded-lg border border-destructive/30 bg-destructive/8 px-2.5 py-1.5 text-xs text-destructive'
              }
            >
              <ShieldAlert
                className={
                  revocation.pending
                    ? 'mt-0.5 size-3.5 shrink-0 text-amber-700'
                    : 'mt-0.5 size-3.5 shrink-0'
                }
                aria-hidden="true"
              />
              <span className="wrap-anywhere">{revokeReason}</span>
            </p>
          )}
          {turnWide && (
            <p className="flex items-center gap-1.5 rounded-lg border border-destructive/30 bg-destructive/8 px-2.5 py-1.5 text-xs text-destructive">
              <ShieldAlert className="size-3.5 shrink-0" />
              此申请涉及整轮权限，仅限本人核对后决定。
            </p>
          )}
          {boundLoading && (
            <div className="flex items-center gap-1.5 text-xs text-muted-foreground">
              <LoaderCircle className="size-3.5 motion-safe:animate-spin" />
              <span>正在分页读取完整审批材料…</span>
            </div>
          )}
          {!boundLoading && boundLoaded?.error && (
            <div className="flex items-center justify-between gap-2 rounded-lg border border-destructive/30 bg-destructive/8 px-2.5 py-2 text-xs text-destructive">
              <span className="wrap-anywhere">{boundLoaded.error}</span>
              <Button type="button" size="xs" variant="outline" onClick={() => void loadBoundApproval()}>
                <RefreshCw className="size-3" />
                重试
              </Button>
            </div>
          )}
          {!boundLoading && boundLoaded?.complete && (
            <pre
              dir="ltr"
              className="max-h-[20dvh] overflow-auto overscroll-contain rounded-lg border border-amber-900/10 bg-background px-3 py-2 font-mono text-xs leading-5 whitespace-pre-wrap wrap-anywhere text-foreground sm:text-sm"
            >
              {boundLoaded.parsed ? JSON.stringify(boundLoaded.parsed, null, 2) : boundLoaded.rawText}
            </pre>
          )}
          <div className="mt-2 flex justify-end gap-2">
            <Button
              type="button"
              variant="outline"
              disabled={sending || !available || !boundLoaded?.action_digest}
              onClick={() => void decide(false)}
            >
              拒绝
            </Button>
            <Button type="button" disabled={!allowReady} onClick={() => void decide(true)}>
              允许本次
            </Button>
          </div>
        </AlertDescription>
      </Alert>
    );
  }

  return (
    <Alert id="approval" className="min-w-0 rounded-2xl border-amber-200/80 bg-amber-50/60 p-3 sm:p-4">
      <ShieldQuestion className="size-5 text-amber-800" aria-hidden="true" />
      <AlertTitle className="wrap-anywhere">
        {!canAct
          ? '等待 ' + owner + ' 审批'
          : !available
            ? '重新连接后可审批'
            : (review?.title ?? '正在获取审批请求…')}
      </AlertTitle>
      {canAct && revokedLocally && (
        <AlertDescription className="col-span-full mt-2 min-w-0">
          <p
            role="alert"
            data-bound-approval-revoked={revocation.pending ? 'pending' : 'confirmed'}
            className={
              revocation.pending
                ? 'flex items-start gap-1.5 rounded-lg border border-amber-600/35 bg-amber-50 px-2.5 py-1.5 text-xs text-amber-950'
                : 'flex items-start gap-1.5 rounded-lg border border-destructive/30 bg-destructive/8 px-2.5 py-1.5 text-xs text-destructive'
            }
          >
            <ShieldAlert
              className={
                revocation.pending
                  ? 'mt-0.5 size-3.5 shrink-0 text-amber-700'
                  : 'mt-0.5 size-3.5 shrink-0'
              }
              aria-hidden="true"
            />
            <span className="wrap-anywhere">{revokeReason}</span>
          </p>
        </AlertDescription>
      )}
      {canAct && review && (
        <AlertDescription className="col-span-full mt-2 min-w-0">
          <pre
            dir="ltr"
            className="max-h-[20dvh] overflow-auto overscroll-contain rounded-lg border border-amber-900/10 bg-background px-3 py-2 font-mono text-xs leading-5 whitespace-pre-wrap wrap-anywhere text-foreground sm:text-sm"
          >
            {review.detail}
          </pre>
          <div className="mt-2 flex justify-end gap-2">
            <Button
              type="button"
              variant="outline"
              disabled={sending || !available}
              onClick={() => void decide(false)}
            >
              拒绝
            </Button>
            <Button
              type="button"
              disabled={sending || !available || revokedLocally}
              onClick={() => void decide(true)}
            >
              允许本次
            </Button>
          </div>
        </AlertDescription>
      )}
    </Alert>
  );
}
