import { API, id } from '../../packages/protocol/index.js';
import { Remote, type Request } from '../../packages/protocol/remote.js';
import { renew, socketURL, type BrowserSession } from './session';

type Notify = (state: 'online' | 'offline' | 'denied', text: string) => void;
const day = 24 * 60 * 60 * 1000;
type Pending = { resolve(value: unknown): void; reject(err: Error): void };

/** Keep a single socket per pairing. Never replay a pending action on reconnect. */
export class Connection {
  readonly remote: Remote;
  readonly binding: string;
  private socket?: WebSocket;
  private retry?: number;
  private closed = false;
  private pending = new Map<string, Pending>();
  private ready = false;
  private renewAt: number;

  constructor(
    session: BrowserSession,
    private notify: Notify,
  ) {
    this.binding = session.binding;
    this.renewAt = session.remember ? Date.now() + day : Infinity;
    this.remote = new Remote(session.profile, this.request);
  }

  // A WebSocket can extend the server's idle deadline but cannot set a new
  // cookie. Refresh the persistent cookie on demand, once per active day.
  private refreshCookie() {
    if (Date.now() < this.renewAt) return;
    this.renewAt = Infinity;
    void renew(this.binding).then(
      (valid) => {
        if (this.closed) return;
        if (!valid) {
          this.close();
          this.notify('denied', '登录已失效，请重新登录');
          return;
        }
        this.renewAt = Date.now() + day;
      },
      () => {
        // A temporary HTTP outage should not interrupt a live task.
        this.renewAt = Date.now() + 60_000;
      },
    );
  }

  connect() {
    if (this.closed) return;
    const ws = (this.socket = new WebSocket(socketURL));
    const timeout = window.setTimeout(() => ws.close(), 12_000);
    ws.onopen = () => ws.send(JSON.stringify({ v: API, session: this.binding }));
    ws.onmessage = (event) => {
      if (this.closed || this.socket !== ws) return;
      let message;
      try {
        message = JSON.parse(event.data);
        if (!this.ready) {
          if (message.ready !== this.remote.cfg.name) throw Error();
          window.clearTimeout(timeout);
          this.ready = true;
          this.notify('online', '');
          return;
        }
      } catch {
        this.close();
        this.notify('denied', '无法验证账号信息，请检查 Key 和服务地址');
        return;
      }
      const cb = this.pending.get(message.id);
      if (!cb) return;
      this.pending.delete(message.id);
      if (message.error) cb.reject(Error(message.error));
      else cb.resolve(message.data);
    };
    ws.onclose = ({ code }) => {
      window.clearTimeout(timeout);
      this.ready = false;
      for (const cb of this.pending.values()) cb.reject(Error('连接已断开。请先查看任务历史再重试。'));
      this.pending.clear();
      if (this.closed) return;
      if (code === 4003 || code === 4009) {
        this.notify('denied', '登录已失效，请重新登录');
        return;
      }
      this.notify('offline', '连接已断开，正在重试…');
      this.retry = window.setTimeout(() => this.connect(), 4000);
    };
  }

  close() {
    this.closed = true;
    this.ready = false;
    window.clearTimeout(this.retry);
    this.socket?.close();
  }

  private request: Request = (op, fields = {}, rid = id()) => {
    const socket = this.socket;
    if (!this.ready || socket?.readyState !== WebSocket.OPEN) return Promise.reject(Error('尚未连接'));
    return new Promise((resolve, reject) => {
      const frame = JSON.stringify({ op, id: rid, ...fields });
      const timeout = window.setTimeout(() => {
        this.pending.delete(rid);
        reject(Error('请求超时，请查看任务状态'));
      }, 45_000);
      this.pending.set(rid, {
        resolve: (value) => {
          window.clearTimeout(timeout);
          resolve(value);
        },
        reject: (error) => {
          window.clearTimeout(timeout);
          reject(error);
        },
      });
      try {
        socket.send(frame);
        this.refreshCookie();
      } catch (error) {
        window.clearTimeout(timeout);
        this.pending.delete(rid);
        reject(error);
      }
    });
  };
}
