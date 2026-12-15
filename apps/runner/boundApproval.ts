import { setTimeout as delay } from 'node:timers/promises';
import type { NativeReview } from '../../packages/agents/codexReview.js';
import { id } from '../../packages/protocol/index.js';
import { check, validId } from '../../packages/storage/common.js';
import { contact } from '../../packages/transport/ipc.js';

type State = { approval_id?: string; reviewing?: boolean };

// The worker owns all bound decisions. The runner only remembers the active
// request IDs and exposes the oldest manual request to long-poll readers.
export class BoundApproval {
  private requests = new Map<string, State>();
  // The queued Job can already be marked pending before our first poll.
  private visible?: State;
  private closed = new AbortController();
  constructor(
    private socket: string,
    private id: string,
    private binding_id: string,
    private publish: (state: State) => void,
  ) {}

  close() {
    this.closed.abort();
  }

  private update(key: string, state?: State) {
    if (this.closed.signal.aborted) return;
    if (state) this.requests.set(key, state);
    else this.requests.delete(key);
    const states = [...this.requests.values()];
    const approval_id = states.find((s) => s.approval_id)?.approval_id;
    const reviewing = states.some((s) => s.reviewing) || undefined;
    if (
      !this.visible ||
      this.visible.approval_id !== approval_id ||
      this.visible.reviewing !== reviewing
    )
      this.publish((this.visible = { approval_id, reviewing }));
  }

  async command(signal: AbortSignal) {
    check(await this.poll('command', signal), 'Command was not approved');
  }

  async native(request: NativeReview, signal: AbortSignal) {
    const request_id = id();
    const pending = AbortSignal.any([signal, this.closed.signal]);
    pending.throwIfAborted();
    const { approval_id } = await contact(this.socket, {
      op: 'native.open',
      id: this.id,
      binding_id: this.binding_id,
      request_id,
      ...request,
    });
    return this.poll('native', pending, request_id, validId(approval_id));
  }

  private async poll(
    kind: 'command' | 'native',
    signal: AbortSignal,
    request_id?: string,
    approval_id?: string,
  ) {
    const data = { id: this.id, binding_id: this.binding_id, request_id, approval_id };
    const key = request_id ?? kind;
    let finished = false;
    try {
      const deadline = Date.now() + 600_000;
      while (!signal.aborted && Date.now() < deadline) {
        const reply = await contact(this.socket, { ...data, op: kind + '.poll' });
        if (signal.aborted) break;
        if (reply?.state === 'allow' || reply?.state === 'deny') {
          finished = true;
          return reply.state === 'allow';
        }
        if (reply?.state === 'reviewing') this.update(key, { reviewing: true });
        else if (reply?.state === 'pending')
          this.update(key, { approval_id: reply.approval_id ?? approval_id });
        else break;
        await delay(500, undefined, { signal });
      }
      return false;
    } finally {
      if (!finished) void contact(this.socket, { ...data, op: kind + '.cancel' }).catch(() => {});
      this.update(key);
    }
  }
}
