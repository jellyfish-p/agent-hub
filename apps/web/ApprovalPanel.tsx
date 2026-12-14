import { useEffect, useState } from 'react';
import { ShieldQuestion } from 'lucide-react';
import { Alert, AlertDescription, AlertTitle } from '@/components/ui/alert';
import { Button } from '@/components/ui/button';
import { message, type Job, type Session } from './types';
import { watch } from './watch';

type Preview = { title: string; detail: string };

export function ApprovalPanel({ job, session }: { job: Job; session: Session }) {
  const { remote, target, toast, available } = session;
  const { id, owner, approval_id } = job;
  const mine = owner === remote.cfg.name;
  const [review, setReview] = useState<Preview>();
  const [sending, setSending] = useState(false);

  useEffect(() => {
    if (!mine || !available) return;
    return watch(async (signal) => {
      const data = await remote.peer<Preview>(target, 'agent.approval', { id, approval_id });
      if (!signal.aborted) setReview(data);
    }, toast);
  }, [id, approval_id, mine, available, remote, target, toast]);

  async function decide(allow: boolean) {
    if (sending || !available || !review) return;
    setSending(true);
    try {
      await remote.peer(target, 'agent.approve', { id, approval_id, allow });
    } catch (error) {
      toast(message(error));
      setSending(false);
    }
  }

  return (
    <Alert id="approval" className="min-w-0 rounded-2xl border-amber-200/80 bg-amber-50/60 p-3 sm:p-4">
      <ShieldQuestion className="size-5 text-amber-800" aria-hidden="true" />
      <AlertTitle className="wrap-anywhere">
        {!mine
          ? '等待 ' + owner + ' 审批'
          : !available
            ? '重新连接后可审批'
            : (review?.title ?? '正在获取审批请求…')}
      </AlertTitle>
      {mine && review && (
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
              onClick={() => decide(false)}
            >
              拒绝
            </Button>
            <Button type="button" disabled={sending || !available} onClick={() => decide(true)}>
              允许本次
            </Button>
          </div>
        </AlertDescription>
      )}
    </Alert>
  );
}
