import WebSocket from 'ws';
import { id } from '../protocol/index.js';
import { Remote } from '../protocol/remote.js';
import type { Profile } from './profile.js';
import { hostSystem } from './system.js';

export class PairingError extends Error {}

// Register the handler before the first relay frame can follow the handshake.
export function connect(
  config: Profile,
  serve: boolean,
  receive: (ws: WebSocket, frame: any) => void,
  signal?: AbortSignal,
  onReady?: (ws: WebSocket, frame: { review_v1?: import('../protocol/jobs.js').ReviewService }) => void,
) {
  const os = serve ? hostSystem() : undefined;
  return new Promise<WebSocket>((resolve, reject) => {
    signal?.throwIfAborted();
    const ws = new WebSocket(config.url, {
      ca: config.cert ?? undefined,
      rejectUnauthorized: true,
      perMessageDeflate: false,
      handshakeTimeout: 10000,
      maxPayload: 1024 * 1024,
    });
    const stop = () => ws.terminate();
    signal?.addEventListener('abort', stop, { once: true });
    let ready = false,
      alive = true;
    const timeout = setTimeout(() => ws.terminate(), 10000);
    const heartbeat = setInterval(() => {
      if (!alive) return ws.terminate();
      if (ws.readyState === WebSocket.OPEN) {
        alive = false;
        ws.ping();
      }
    }, 20000);
    ws.on('pong', () => {
      alive = true;
    });
    ws.on('error', (err) => {
      reject(err);
      ws.terminate();
    });
    ws.on('close', (code) => {
      signal?.removeEventListener('abort', stop);
      clearTimeout(timeout);
      clearInterval(heartbeat);
      reject(
        code === 4003 || code === 4009
          ? new PairingError('Pairing refused or duplicate client')
          : new Error('Disconnected during handshake'),
      );
    });
    ws.on('open', () =>
      ws.send(JSON.stringify({ v: config.v, name: config.name, password: config.password, serve, os })),
    );
    ws.on('message', (data, binary) => {
      try {
        if (binary) throw Error('Expected JSON');
        const msg = JSON.parse(data.toString());
        if (!ready) {
          if (msg.ready !== config.name) throw new PairingError('Invalid response from relay');
          onReady?.(ws, msg);
          ready = true;
          clearTimeout(timeout);
          resolve(ws);
        } else receive(ws, msg);
      } catch (err) {
        reject(err);
        ws.terminate();
      }
    });
  });
}

type Listener = (err: Error | null, data?: unknown) => void;

// One multiplexed controller connection. Reconnect on the next new request.
// Never replay an in-flight mutation after a disconnect.
export class Controller {
  private connecting?: Promise<WebSocket>;
  private pending = new Map<string, Listener>();
  readonly remote: Remote;
  constructor(private config: Profile) {
    this.remote = new Remote(config, this.request.bind(this));
  }
  private async open() {
    if (!this.connecting) {
      const attempt = connect(this.config, false, (_, msg) => {
        this.pending.get(msg.id)?.(msg.error ? new Error(msg.error) : null, msg.data);
      });
      this.connecting = attempt;
      try {
        const ws = await attempt;
        ws.on('close', () => {
          this.connecting = undefined;
          for (const done of this.pending.values())
            done(new Error('Disconnected. Check job status before retrying.'));
        });
      } catch (err) {
        this.connecting = undefined;
        throw err;
      }
    }
    return this.connecting;
  }
  async request(op: string, fields: Record<string, unknown> = {}, rid = id()): Promise<any> {
    const ws = await this.open();
    if (!ws || ws.readyState !== WebSocket.OPEN) throw Error('Disconnected');
    return new Promise((resolve, reject) => {
      const timer = setTimeout(
        () => done(new Error('Request timed out. Check job status before retrying.')),
        45000,
      );
      const done: Listener = (err, data) => {
        clearTimeout(timer);
        this.pending.delete(rid);
        if (err) reject(err);
        else resolve(data);
      };
      this.pending.set(rid, done);
      ws.send(JSON.stringify({ op, id: rid, ...fields }), (err) => {
        if (err) done(err);
      });
    });
  }
  close() {
    void this.connecting?.then(
      (ws) => ws.terminate(),
      () => {},
    );
  }
}
