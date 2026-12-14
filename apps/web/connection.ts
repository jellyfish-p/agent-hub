import { API, id } from '../../packages/protocol/index.js';
import { Remote, type Profile, type Request } from '../../packages/protocol/remote.js';

type Config = Profile & { v: string; kind: string; url: string; password: string };
type Pending = { resolve(value: unknown): void; reject(err: Error): void };

/** Keep a single socket per pairing. Never replay a pending action on reconnect. */
export class Connection {
  readonly remote: Remote;
  private socket?: WebSocket;
  private retry?: number;
  private closed = false;
  private pending = new Map<string, Pending>();
  private ready = false;

  constructor(
    private config: Config,
    private notify: (online: boolean, message: string) => void,
  ) {
    if (!crypto.subtle) throw Error('请使用受信任的 HTTPS 页面');
    const url = new URL(config.url);
    const local = ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname);
    if (
      config.v !== API ||
      config.kind !== 'remote' ||
      !config.peers ||
      !config.name ||
      !config.password ||
      !config.library ||
      url.host !== location.host ||
      url.pathname !== '/ws' ||
      url.search ||
      url.hash ||
      url.username ||
      url.password ||
      !(url.protocol === 'wss:' || (local && url.protocol === 'ws:'))
    )
      throw Error('请选择本服务签发的 Web 配对文件');
    this.remote = new Remote(config, this.request);
  }

  connect() {
    if (this.closed) return;
    const { url, name, password } = this.config;
    const ws = (this.socket = new WebSocket(url));
    const timeout = window.setTimeout(() => ws.close(), 12_000);
    ws.onopen = () => ws.send(JSON.stringify({ v: API, name, password }));
    ws.onmessage = (event) => {
      if (this.closed) return;
      let message;
      try {
        message = JSON.parse(event.data);
      } catch {
        ws.close(4000);
        return;
      }
      if (!this.ready && message?.ready === name) {
        window.clearTimeout(timeout);
        this.ready = true;
        this.notify(true, '');
        return;
      }
      const cb = this.pending.get(message?.id);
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
      this.notify(false, code === 4003 ? '配对失败，请重新选择配置' : '连接已断开，正在重试…');
      if (code !== 4003) this.retry = window.setTimeout(() => this.connect(), 4000);
    };
  }

  close() {
    this.closed = true;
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
      } catch (error) {
        window.clearTimeout(timeout);
        this.pending.delete(rid);
        reject(error);
      }
    });
  };
}
