import { setTimeout as sleep } from 'node:timers/promises';
import type WebSocket from 'ws';
import { discover } from '../../packages/agents/index.js';
import { API, pack, unpack } from '../../packages/protocol/index.js';
import { check, errorText, validId } from '../../packages/storage/common.js';
import { now } from '../../packages/storage/jobs.js';
import { connect, PairingError } from '../../packages/transport/socket.js';
import type { Profile } from '../../packages/transport/profile.js';
import { Workstation } from './workstation.js';

const mutations = new Set([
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
    if (mutations.has(action)) host.jobs.claim(rid, request.time);
    reply = { value: await host.route(sender, action, args, frame.web === true) };
  } catch (error) {
    reply = { error: errorText(error) };
  }
  let data = await pack(key, label + '|reply', reply);
  if (data.length > 1000000)
    data = await pack(key, label + '|reply', { error: 'Response too large. Narrow the query' });
  if (ws.readyState === ws.OPEN) ws.send(JSON.stringify({ op: 'reply', id: rid, data }));
}

export async function work(cfg: Profile, project: string, state: string) {
  check(cfg.kind === 'computer', 'A remote profile cannot host jobs');
  const agents = await discover(project);
  const host = new Workstation(cfg.name, project, state, agents);
  console.log('Project', host.project, '| Agents', Object.keys(agents));
  console.log('Registered commands', Object.keys(host.commands()));
  let pending = 0;
  for (;;) {
    try {
      const ws = await connect(cfg, true, (connection, frame) => {
        if (frame.op !== 'call') return;
        if (pending >= 64) {
          connection.terminate();
          return;
        }
        pending++;
        void respond(connection, cfg, host, frame, pending > 32)
          .catch((error) => console.error('Client request failed', errorText(error)))
          .finally(() => pending--);
      });
      console.log(cfg.name, 'online');
      await new Promise<void>((resolve) => ws.once('close', () => resolve()));
    } catch (error) {
      if (error instanceof PairingError) throw error;
      console.error(errorText(error));
    }
    console.error('Disconnected. Retrying in 4 seconds.');
    await sleep(4000);
  }
}
