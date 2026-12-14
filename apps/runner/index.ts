import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { appendFileSync } from 'node:fs';
import { check, errorText, validId } from '../../packages/storage/common.js';
import { Jobs, live, now, safeSession } from '../../packages/storage/jobs.js';
import { listen } from '../../packages/transport/ipc.js';
import { runAgent, type AgentHooks } from '../../packages/agents/index.js';

async function terminal(spec: Record<string, any>, hooks: AgentHooks) {
  const [cmd, ...args] = spec.argv;
  const child = spawn(cmd, args, { cwd: spec.cwd, stdio: ['ignore', 'pipe', 'pipe'], detached: true });
  if (child.pid) hooks.started(child.pid);
  for (const stream of [child.stdout, child.stderr]) stream.setEncoding('utf8').on('data', hooks.emit);
  function kill(signal: NodeJS.Signals) {
    if (!child.pid) return;
    try {
      process.kill(-child.pid, signal);
    } catch {}
  }
  let force: NodeJS.Timeout | undefined;
  const abort = () => {
    kill('SIGTERM');
    force = setTimeout(() => kill('SIGKILL'), 4000);
  };
  hooks.signal.addEventListener('abort', abort, { once: true });
  try {
    const [code] = await once(child, 'close');
    hooks.publish({ exit_code: code });
    check(code === 0, 'Process exited with code ' + code);
  } finally {
    hooks.signal.removeEventListener('abort', abort);
    clearTimeout(force);
  }
}

async function supervise(root: string, jid: string) {
  const jobs = new Jobs(root);
  const status = jobs.status(jid);
  check(status.state === 'queued', 'Already started');
  const spec = jobs.spec(jid);
  const abort = new AbortController();
  const watchers = new Set<() => void>();
  let steer: Parameters<AgentHooks['onSteer']>[0] | undefined;
  let result: string | undefined;
  let size = 0;
  function wake() {
    for (const done of watchers) done();
  }
  function publish(fields: Record<string, any>) {
    Object.assign(status, fields);
    jobs.save(status);
    wake();
  }
  function emit(text: string) {
    const left = 16 * 1024 ** 2 - size;
    if (left <= 0 || !text) return;
    const bytes = Buffer.from(text).subarray(0, left);
    appendFileSync(jobs.log(jid), bytes);
    size += bytes.length;
    wake();
  }
  function stop() {
    if (!abort.signal.aborted && live(status.state)) {
      publish({ state: 'stopping', can_steer: false });
      abort.abort();
    }
  }
  const control = await listen(async (msg) => {
    if (msg.op === 'stop') {
      stop();
      return true;
    }
    if (msg.op === 'wait') {
      if (msg.version === status.version && msg.offset === size && live(status.state)) {
        await new Promise<void>((done) => {
          const finish = () => {
            clearTimeout(timer);
            watchers.delete(finish);
            done();
          };
          const timer = setTimeout(finish, Math.min(msg.ms, 25000));
          watchers.add(finish);
        });
      }
      return true;
    }
    check(
      msg.op === 'steer' && steer && status.can_steer && status.state === 'running',
      'No active turn to steer',
    );
    const req = msg.request;
    check(req.turn === status.turn_id, 'Mismatched turn ID');
    const ack = await steer(req);
    return { accepted: true, id: jid, turn_id: req.turn, steer_id: req.key, ...ack };
  });
  process.on('SIGTERM', stop);
  process.on('SIGINT', stop);
  const hooks: AgentHooks = {
    signal: abort.signal,
    emit,
    publish,
    started: (pid) => publish({ pid }),
    onSteer: (handler) => {
      steer = handler;
    },
  };
  try {
    Object.assign(status, { supervisor: process.pid, state: 'running' });
    jobs.save(status, control.path);
    // Handle cancellation between the queued row and the listener becoming available.
    if (jobs.stopRequested(jid)) {
      stop();
      return;
    }
    if (status.kind === 'agent') {
      const { answer, session } = await runAgent(spec, hooks);
      if (abort.signal.aborted) return;
      check(typeof answer === 'string' && answer.length, 'No final answer from the agent');
      if (safeSession(session)) status.session = session;
      if (!size) emit(answer);
      result = Array.from(answer.slice(0, 120000)).slice(0, 60000).join('');
    } else await terminal(spec, hooks);
    status.state = 'done';
  } catch (error) {
    if (!abort.signal.aborted) {
      status.state = 'failed';
      status.error = errorText(error);
      emit('\n' + status.error);
    }
  } finally {
    if (abort.signal.aborted) status.state = 'stopped';
    Object.assign(status, { ended: now(), can_steer: false });
    jobs.save(status, undefined, result);
    wake();
    control.close();
    jobs.close();
  }
}

process.umask(0o077);
await supervise(process.argv[2], validId(process.argv[3]));
