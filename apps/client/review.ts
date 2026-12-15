import type WebSocket from 'ws';
import type { ReviewService } from '../../packages/protocol/jobs.js';
import type { Fields } from '../../packages/storage/operations.js';
import { check } from '../../packages/storage/common.js';

type Outcome = 'allow' | 'deny' | 'needs_user' | 'failed';
type Ticket = { digest: string; fingerprint: string; finish: (value: Outcome) => void };
export class Reviews {
  private socket?: WebSocket;
  private pending = new Map<string, Ticket>();
  service?: ReviewService;
  ready(ws: WebSocket, service?: ReviewService) {
    this.disconnect();
    this.socket = ws;
    this.service =
      service &&
      typeof service.provider === 'string' &&
      typeof service.model === 'string' &&
      /^[a-f0-9]{64}$/.test(service.fingerprint)
        ? service
        : undefined;
    ws.once('close', () => {
      if (this.socket === ws) this.disconnect();
    });
  }
  private disconnect() {
    this.socket = undefined;
    for (const ticket of this.pending.values()) ticket.finish('failed');
  }
  receive(ws: WebSocket, reply: Fields) {
    if (ws !== this.socket || reply.op !== 'review.result') return;
    const ticket = this.pending.get(reply.id);
    if (!ticket || ticket.digest !== reply.action_digest || ticket.fingerprint !== reply.fingerprint)
      return;
    const ok =
      typeof reply.reason === 'string' &&
      ['allow', 'deny', 'needs_user', 'failed'].includes(reply.outcome);
    ticket.finish(ok ? reply.outcome : 'failed');
  }
  cancel(id: string) {
    const ticket = this.pending.get(id);
    if (!ticket) return;
    ticket.finish('failed');
    if (this.socket?.readyState === 1) this.socket.send(JSON.stringify({ op: 'review.cancel', id }));
  }
  submit(id: string, action_digest: string, fingerprint: string, expires: number, material: Fields) {
    const ws = this.socket;
    const remaining_ms = Math.min(30000, Math.floor(expires * 1000 - Date.now()));
    check(
      remaining_ms > 0 && ws?.readyState === 1 && fingerprint === this.service?.fingerprint,
      'Review unavailable',
    );
    check(
      !this.pending.has(id) && Buffer.byteLength(JSON.stringify(material)) <= 16384,
      'Invalid review',
    );
    return new Promise<Outcome>((resolve) => {
      const timer = setTimeout(() => this.cancel(id), remaining_ms);
      const finish = (value: Outcome) => {
        clearTimeout(timer);
        this.pending.delete(id);
        resolve(value);
      };
      this.pending.set(id, { digest: action_digest, fingerprint, finish });
      ws.send(
        JSON.stringify({ op: 'review.submit', id, action_digest, fingerprint, remaining_ms, material }),
        (error) => {
          if (error && this.pending.has(id)) finish('failed');
        },
      );
    });
  }
}
