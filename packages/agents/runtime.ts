import { spawn, type ChildProcessByStdio } from 'node:child_process';
import { check } from '../storage/common.js';
import { bounded } from '../storage/files.js';
import type { NativeReview } from './codexReview.js';
import type { RemoteMcp } from './strictRemote.js';
import type { Speed, ToolActivity } from '../protocol/jobs.js';
import type { Readable, Writable } from 'node:stream';

export { check };
export type Fields = Record<string, any>;
export interface AgentSpec {
  agent: 'codex' | 'claude' | 'opencode' | 'gemini' | 'agy' | 'ollama';
  cwd: string;
  executable: string | null;
  prompt: string;
  images: string[];
  model: string;
  effort: string;
  speed?: Speed;
  swarm?: boolean;
  legacy_fast?: boolean;
  permission?: string;
  permission_prompt?: boolean;
  strict_remote?: boolean;
  remote_mcp?: RemoteMcp;
  binding_id?: string;
  session: string | null;
  history?: { role: 'user' | 'assistant'; content: string }[];
  streaming: boolean;
  supports_steer: boolean;
  steer_priorities?: string[];
  full_access?: boolean;
  variant_mode?: 'flag' | 'suffix';
  think?: boolean | string;
}
export type Answer = { answer: string; session?: string | null };
export type Steer = {
  key: string;
  turn: string;
  prompt: string;
  images: string[];
  summary: string;
  userText?: string;
  priority?: string;
};
type Delivery = { delivery: 'sent' | 'confirmed'; priority?: string };
export interface AgentHooks {
  signal: AbortSignal;
  emit(text: string): void;
  started(pid: number): void;
  publish(fields: Fields): void;
  activity?(entry: ToolActivity): void;
  recordInput?(text: string): void;
  approveNative?(request: NativeReview, signal: AbortSignal): Promise<boolean>;
  approve?(request: { title: string; detail: string }, signal?: AbortSignal): Promise<boolean>;
  onSteer(handler: (request: Steer) => Promise<Delivery>): void;
}

export const LIMIT = 16 * 1024 ** 2;
// File storage validates the digest, dimensions and encoding before dispatch.
// Re-read without following symlinks, retaining the original bytes.
export function image(path: string) {
  const bytes = bounded(path);
  check(bytes.length <= 20 * 1024 ** 2, 'Invalid image size');
  let mimeType: string;
  if (bytes.subarray(0, 8).equals(Buffer.from('89504e470d0a1a0a', 'hex'))) mimeType = 'image/png';
  else if (bytes[0] === 0xff && bytes[1] === 0xd8) mimeType = 'image/jpeg';
  else if (bytes.toString('ascii', 0, 4) === 'RIFF' && bytes.toString('ascii', 8, 12) === 'WEBP')
    mimeType = 'image/webp';
  else throw new Error('Invalid image data');
  return { data: bytes.toString('base64'), mimeType };
}

// Parse an event only once the entire byte sequence has arrived. Never include
// source lines in parse errors, as they can contain private tool events.
export function parseJSON(text: string): Fields {
  let result: unknown;
  try {
    result = JSON.parse(text);
  } catch {
    throw new Error('Invalid agent JSON');
  }
  check(result && typeof result === 'object' && !Array.isArray(result), 'Invalid agent event');
  return result;
}

export async function* records(source: AsyncIterable<Uint8Array>, max = LIMIT) {
  let size = 0;
  let chunks: Buffer[] = [];
  for await (const raw of source) {
    const chunk = Buffer.isBuffer(raw) ? raw : Buffer.from(raw);
    let offset = 0;
    while (offset < chunk.length) {
      const newline = chunk.indexOf(10, offset);
      const part = chunk.subarray(offset, newline < 0 ? undefined : newline);
      size += part.length;
      check(size <= max, 'Agent event exceeded size limit');
      chunks.push(part);
      if (newline < 0) break;
      const line = Buffer.concat(chunks, size).toString('utf8').trim();
      chunks = [];
      size = 0;
      if (line) yield parseJSON(line);
      offset = newline + 1;
    }
  }
  const final = Buffer.concat(chunks, size).toString('utf8').trim();
  if (final) yield parseJSON(final);
}

export async function timeout<T>(task: Promise<T>, ms: number, message: string): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const expired = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(message)), ms);
  });
  try {
    return await Promise.race([task, expired]);
  } finally {
    clearTimeout(timer);
  }
}

type Child = ChildProcessByStdio<Writable, Readable, null>;
export interface AgentProcess {
  child: Child;
  send(packet: Fields): void;
  closed: Promise<number | null>;
  interrupt?: () => void;
}

// Agents run in their own process groups. On cancellation, prefer a native
// interrupt where supported, then close stdin, then reap the group.
export async function runChild<T>(
  spec: Pick<AgentSpec, 'agent' | 'executable' | 'cwd'> & { effort?: string; strict_remote?: boolean },
  args: string[],
  hooks: Pick<AgentHooks, 'signal'> & Partial<Pick<AgentHooks, 'started' | 'publish'>>,
  execute: (proc: AgentProcess) => Promise<T>,
): Promise<T> {
  hooks.signal.throwIfAborted();
  check(spec.executable, 'Agent executable unavailable');
  const child = spawn(spec.executable, args, {
    cwd: spec.cwd,
    stdio: ['pipe', 'pipe', 'ignore'],
    detached: true,
    env:
      spec.agent === 'claude'
        ? {
            ...process.env,
            CLAUDE_CODE_EFFORT_LEVEL: spec.effort || undefined,
            ...(spec.strict_remote && {
              ENABLE_TOOL_SEARCH: 'false',
              CLAUDE_CODE_DISABLE_AUTO_MEMORY: '1',
            }),
          }
        : process.env,
  });
  const closed = new Promise<number | null>((done) => child.once('close', (code) => done(code)));
  const { promise: failure, reject } = Promise.withResolvers<never>();
  const proc: AgentProcess = {
    child,
    closed,
    send(packet) {
      check(child.stdin.writable, 'Agent process closed its input');
      child.stdin.write(JSON.stringify(packet) + '\n');
    },
  };
  const abort = () => {
    try {
      proc.interrupt?.();
    } catch {
      /* May have already exited. */
    }
    reject(hooks.signal.reason);
  };
  child.on('error', reject);
  child.stdin.on('error', reject);
  hooks.signal.addEventListener('abort', abort, { once: true });
  function terminate(signal: NodeJS.Signals) {
    if (!child.pid) return;
    try {
      if (process.platform === 'win32') child.kill(signal);
      else process.kill(-child.pid, signal);
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'ESRCH') throw e;
    }
  }
  try {
    if (child.pid) hooks.started?.(child.pid);
    const result = await Promise.race([failure, execute(proc)]);
    hooks.signal.throwIfAborted();
    return result;
  } catch (error) {
    // A failed tool-set check must not leave the CLI acting during shutdown.
    if (spec.strict_remote) terminate('SIGKILL');
    throw error;
  } finally {
    hooks.signal.removeEventListener('abort', abort);
    child.stdin.end();
    child.stdout.resume();
    const grace = hooks.signal.aborted && !proc.interrupt ? 0 : 1500;
    if ((await timeout(closed, grace, 'Process did not exit').catch(() => undefined)) === undefined) {
      terminate('SIGTERM');
      if (
        (await timeout(closed, 2000, 'Process did not terminate').catch(() => undefined)) === undefined
      ) {
        terminate('SIGKILL');
        child.stdout.destroy();
        child.stdin.destroy();
        await closed;
      }
    }
    if (child.exitCode !== null) hooks.publish?.({ exit_code: child.exitCode });
  }
}

// A second message from a CLI can upgrade 'sent' to 'confirmed' after the
// controller has received an acknowledgement. Never increment the count twice.
export class Receipts {
  private last?: string;
  private count = 0;
  private pending = new Map<
    string,
    {
      req: Steer;
      timer: NodeJS.Timeout;
      resolve: (value: Delivery) => void;
      reject: (error: Error) => void;
      sent: boolean;
    }
  >();
  constructor(private hooks: AgentHooks) {}

  register(req: Steer, strict = false) {
    const { promise, resolve, reject } = Promise.withResolvers<Delivery>();
    const timer = strict
      ? setTimeout(
          () =>
            this.finish(
              req.key,
              new Error('Codex did not confirm delivery. Check agent_get before retrying.'),
            ),
          10000,
        )
      : setTimeout(() => this.publish(req.key, 'sent'), 300);
    this.pending.set(req.key, { req, timer, resolve, reject, sent: false });
    return promise;
  }

  private publish(key: string, delivery: Delivery['delivery'] | 'rejected') {
    const pending = this.pending.get(key);
    if (!pending) return;
    if (pending.sent) {
      if (this.last === key) this.hooks.publish({ last_steer_delivery: delivery });
    } else if (delivery !== 'rejected') {
      const { summary, priority, userText } = pending.req;
      // Persist once before publishing the new count, even if the controller disconnected.
      this.hooks.recordInput?.(userText ?? summary);
      pending.sent = true;
      this.last = key;
      this.hooks.publish({
        steer_count: ++this.count,
        last_steer: summary,
        last_steer_id: key,
        last_steer_delivery: delivery,
        ...(priority ? { last_steer_priority: priority } : {}),
      });
      pending.resolve(priority ? { delivery, priority } : { delivery });
    }
  }

  finish(key: string, error?: Error) {
    const pending = this.pending.get(key);
    if (!pending) return;
    clearTimeout(pending.timer);
    this.publish(key, error ? 'rejected' : 'confirmed');
    if (error) {
      if (pending.sent) this.hooks.emit('\n[追加指令未确认] ' + error.message + '\n');
      pending.reject(error);
    }
    this.pending.delete(key);
  }

  close() {
    for (const key of this.pending.keys())
      this.finish(key, new Error('Agent closed before confirming delivery'));
  }
}

// Handshake calls are sequential. While a turn is running, adapters correlate
// their own outstanding steer requests using ids from the same sequence.
export class Rpc {
  private seq = 0;
  private reader: AsyncGenerator<Fields>;
  private incoming = new Map<number | string, AbortController>();
  constructor(
    private proc: AgentProcess,
    private name: 'Codex' | 'agy',
    private notify: (method: string, params: Fields, id?: number | string) => void,
    private onRequest?: (method: string, params: Fields, signal: AbortSignal) => Promise<Fields>,
  ) {
    this.reader = records(proc.child.stdout);
    void proc.closed.then(() => {
      for (const pending of this.incoming.values()) pending.abort();
      this.incoming.clear();
    });
  }

  send(packet: Fields) {
    this.proc.send(this.name === 'agy' ? { jsonrpc: '2.0', ...packet } : packet);
  }

  request(method: string, params: Fields) {
    const id = ++this.seq;
    this.send({ id, method, params });
    return id;
  }

  result(packet: Fields, method: string): Fields {
    if (packet.error) {
      if (this.name === 'agy' && packet.error.code === -32000)
        throw new Error('Sign in locally with agy before starting an ACP task');
      throw new Error(
        `${this.name} ${method}: ${String(packet.error.message ?? 'request failed').slice(0, 250)}`,
      );
    }
    check(packet.result && typeof packet.result === 'object', 'Invalid RPC response');
    return packet.result;
  }

  async next() {
    const { done, value } = await this.reader.next();
    check(!done, this.name + ' disconnected before completion');
    if (!value.method) return value;
    if ('id' in value) {
      const { id, method, params } = value;
      check(!this.incoming.has(id), 'Duplicate client request');
      if (!this.onRequest || this.incoming.size >= 16) {
        this.send({ id, error: { code: -32601, message: 'Unsupported client request' } });
        return;
      }
      // Continue reading notifications, cancellations and steering replies
      // while an operator is reviewing a request.
      const pending = new AbortController();
      this.incoming.set(id, pending);
      const respond = (fields: Fields) => {
        if (pending.signal.aborted) return;
        this.incoming.delete(id);
        if (this.proc.child.stdin.writable) this.send({ id, ...fields });
      };
      void this.onRequest(method, params ?? {}, pending.signal).then(
        (result) => respond({ result }),
        () => respond({ error: { code: -32601, message: 'Unsupported client request' } }),
      );
    } else {
      if (value.method === 'serverRequest/resolved') {
        const id = value.params?.requestId;
        this.incoming.get(id)?.abort();
        this.incoming.delete(id);
      }
      this.notify(value.method, value.params ?? {}, value.id);
    }
  }

  call(method: string, params: Fields): Promise<Fields> {
    const id = this.request(method, params);
    const receive = async () => {
      for (;;) {
        const obj = await this.next();
        if (obj?.id === id) return this.result(obj, method);
      }
    };
    return timeout(
      receive(),
      this.name === 'agy' ? 45000 : 60000,
      this.name + ' did not respond to ' + method + ' in time',
    );
  }
}
