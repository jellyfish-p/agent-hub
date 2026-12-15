import { watchFile } from 'node:fs';
import { setTimeout as sleep } from 'node:timers/promises';
import { isDeepStrictEqual } from 'node:util';
import type WebSocket from 'ws';
import { discover } from '../../packages/agents/index.js';
import { API, pack, unpack } from '../../packages/protocol/index.js';
import { check, errorText, validId } from '../../packages/storage/common.js';
import { now } from '../../packages/storage/jobs.js';
import { connect, PairingError } from '../../packages/transport/socket.js';
import type { Profile } from '../../packages/transport/profile.js';
import { Workstation } from './workstation.js';
import { configFile, findServer, paired, servers, type Server } from './servers.js';

const mutations = new Set([
  'workspace.open',
  'agent.start',
  'agent.steer',
  'agent.approve',
  'agent.stop',
  'terminal.start',
  'job.stop',
  'shell.open',
  'shell.write',
  'shell.resize',
  'shell.close',
]);

async function respond(ws: WebSocket, cfg: Profile, host: Workstation, frame: any, busy: boolean) {
  const rid = validId(frame.id);
  const sender = frame.sender;
  check(typeof sender === 'string' && Object.hasOwn(cfg.peers, sender), 'Unknown peer');
  const key = cfg.peers[sender],
    label = [API, sender, cfg.name, rid].join('|');
  let reply;
  try {
    check(!busy, 'Too many pending requests');
    const request = await unpack(key, label, frame.data);
    check(
      Number.isFinite(request.time) && Math.abs(now() - request.time) < 120,
      'Check both system clocks',
    );
    const { action, args } = request;
    check(
      typeof action === 'string' && args && typeof args === 'object' && !Array.isArray(args),
      'Invalid request',
    );
    if (mutations.has(action) || args.operation_id !== undefined || action === 'approval.decide')
      host.jobs.claim(rid, request.time);
    reply = { value: await host.route(sender, action, args, frame.web === true) };
  } catch (error) {
    reply = { error: errorText(error) };
  }
  let data = await pack(key, label + '|reply', reply);
  if (data.length > 1000000)
    data = await pack(key, label + '|reply', { error: 'Response too large. Narrow the query' });
  if (ws.readyState === ws.OPEN) ws.send(JSON.stringify({ op: 'reply', id: rid, data }));
}

export async function work(
  cfg: Profile,
  project: string,
  state: string,
  name = cfg.name,
  signal?: AbortSignal,
) {
  check(cfg.kind === 'computer', 'A remote profile cannot host jobs');
  const agents = await discover(project);
  signal?.throwIfAborted();
  const host = new Workstation(cfg.name, project, state, agents);
  const control = await host.enableControl(cfg);
  const label = '[' + name + ']';
  const pending = new Set<Promise<void>>();
  function receive(connection: WebSocket, frame: { op: string }) {
    if (signal?.aborted) return;
    if (frame.op === 'review.result') return control.store.reviews.receive(connection, frame);
    if (frame.op !== 'call') return;
    if (pending.size >= 64) {
      connection.terminate();
      return;
    }
    const reply = respond(connection, cfg, host, frame, pending.size >= 32)
      .catch((error) => console.error(label, 'Client request failed', errorText(error)))
      .finally(() => pending.delete(reply));
    pending.add(reply);
  }
  try {
    console.log(label, 'Project', host.project, '| Agents', Object.keys(agents));
    console.log(label, 'Registered commands', Object.keys(host.commands()));
    while (!signal?.aborted) {
      try {
        const ws = await connect(cfg, true, receive, signal, (socket, ready) => {
          control.store.reviews.ready(socket, ready.review_v1);
          control.online();
        });
        console.log(label, cfg.name, 'online');
        await new Promise<void>((resolve) => ws.once('close', () => resolve()));
      } catch (error) {
        if (signal?.aborted) return;
        if (error instanceof PairingError) throw error;
        console.error(label, errorText(error));
      }
      if (signal?.aborted) return;
      console.error(label, 'Disconnected. Retrying in 4 seconds.');
      await sleep(4000, undefined, { signal });
    }
  } finally {
    await Promise.allSettled(pending);
    control.close();
    host.jobs.close();
  }
}

// Each connection owns its workstation and retry loop. A change to one entry
// must not break the other relays' in-flight requests or restart their clients.
export function serve(names: string[]) {
  const running = new Map<string, { cfg: Profile; project: string; stop: AbortController }>();
  const selected = new Set(names);
  const initial = servers();
  for (const name of selected) findServer(name, initial);

  function refresh(list: Server[]) {
    const wanted = new Map<string, ReturnType<typeof paired> & { project: string }>();
    for (const entry of list) {
      const { name, project } = entry;
      if (selected.size && !selected.has(name)) continue;
      try {
        const pair = paired(entry);
        check(project, '请运行 agent-hub server edit ' + name + ' 设置项目目录。');
        wanted.set(name, { ...pair, project });
      } catch (error) {
        console.error('[' + name + ']', errorText(error));
      }
    }
    for (const [name, { cfg, project, stop }] of running) {
      const next = wanted.get(name);
      if (next?.project === project && isDeepStrictEqual(next.cfg, cfg)) continue;
      running.delete(name);
      stop.abort();
      console.log('已断开', name);
    }
    for (const [name, { cfg, project, state }] of wanted) {
      if (running.has(name)) continue;
      const stop = new AbortController();
      running.set(name, { cfg, project, stop });
      void work(cfg, project, state, name, stop.signal).catch((error) => {
        if (stop.signal.aborted) return;
        running.delete(name);
        console.error('[' + name + ']', errorText(error));
        if (!running.size) process.exitCode = 1;
      });
    }
  }
  refresh(initial);
  check(running.size, '没有可连接的服务端，请运行 agent-hub setup 或 agent-hub server edit NAME。');
  watchFile(configFile, { interval: 500, persistent: false }, () => {
    try {
      refresh(servers());
    } catch (error) {
      console.error(errorText(error));
    }
  });
}
