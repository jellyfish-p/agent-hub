import { id } from '../../packages/protocol/index.js';
import { check } from '../../packages/storage/common.js';

type Preview = { title: string; detail: string };
type Pending = { preview: Preview; finish: (allow: boolean) => void };

// Only the random request ID goes into the shared job history. Tool arguments
// and the resolver stay in this runner until a decision, cancellation or exit.
export class Approvals {
  private pending = new Map<string, Pending>();
  private closed = false;

  constructor(private publish: (key?: string) => void) {}

  request({ title, detail }: Preview, signal?: AbortSignal): Promise<boolean> {
    if (
      this.closed ||
      signal?.aborted ||
      this.pending.size >= 16 ||
      typeof title !== 'string' ||
      !title.trim() ||
      title.length > 128 ||
      typeof detail !== 'string' ||
      !detail.trim() ||
      detail.length > 16384
    )
      return Promise.resolve(false);
    const key = id();
    return new Promise<boolean>((resolve) => {
      const cancel = () => finish(false);
      const timer = setTimeout(cancel, 10 * 60_000);
      const finish = (allow: boolean) => {
        clearTimeout(timer);
        signal?.removeEventListener('abort', cancel);
        const first = this.pending.keys().next().value === key;
        this.pending.delete(key);
        if (first && !this.closed) this.publish(this.pending.keys().next().value);
        resolve(allow);
      };
      this.pending.set(key, { preview: { title, detail }, finish });
      signal?.addEventListener('abort', cancel, { once: true });
      if (this.pending.size === 1) this.publish(key);
    });
  }

  handle(key: string, decision?: boolean) {
    const request = this.pending.get(key);
    check(request && this.pending.keys().next().value === key, '审批请求已结束');
    if (decision === undefined) return request.preview;
    check(typeof decision === 'boolean', 'Invalid approval decision');
    request.finish(decision);
    return { accepted: true };
  }

  close() {
    this.closed = true;
    for (const request of this.pending.values()) request.finish(false);
  }
}
