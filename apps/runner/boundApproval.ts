import { setTimeout as delay } from 'node:timers/promises';
import { check } from '../../packages/storage/common.js';
import { contact } from '../../packages/transport/ipc.js';

type State = { approval_id?: string; reviewing?: boolean };

// The worker owns all bound decisions. The runner only remembers the active
// request IDs and exposes the oldest manual request to long-poll readers.
export class BoundApproval {
  private requests = new Map<string, State>();
  private visible: State = {};
  constructor(
    private socket: string,
    private id: string,
    private binding_id: string,
    private publish: (state: State) => void,
  ) {}

  private update(key: string, state?: State) {
    if (state) this.requests.set(key, state);
    else this.requests.delete(key);
    const states = [...this.requests.values()];
    const approval_id = states.find((s) => s.approval_id)?.approval_id;
    const reviewing = states.some((s) => s.reviewing) || undefined;
    if (this.visible.approval_id !== approval_id || this.visible.reviewing !== reviewing)
      this.publish((this.visible = { approval_id, reviewing }));
  }

  async command(signal: AbortSignal) {
    check(await this.poll('command', signal), 'Command was not approved');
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
