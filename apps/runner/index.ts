import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { appendFileSync, unlinkSync } from 'node:fs';
import { check, errorText, validId } from '../../packages/storage/common.js';
import { head, saveHeadDelta, type Head } from '../../packages/storage/remote.js';
import { Jobs, commandInput, live, now, safeSession } from '../../packages/storage/jobs.js';
import { contact, listen } from '../../packages/transport/ipc.js';
import { runAgent, type AgentHooks } from '../../packages/agents/index.js';
import { quotaWindows, tokenSnapshot } from '../../packages/agents/metrics.js';
import type { ShellRequest } from './shell.js';
import { Approvals } from './approvals.js';
import { BoundApproval } from './boundApproval.js';

type Input = (data: string, eof: boolean) => Promise<void>;

async function terminal(spec: Record<string, any>, hooks: AgentHooks, onInput: (input: Input) => void) {
  hooks.signal.throwIfAborted();
  if (spec.run_limit_sec !== undefined) {
    check(
      Number.isSafeInteger(spec.run_limit_sec) &&
        spec.run_limit_sec > 0 &&
        spec.run_limit_sec <= 2147483,
      'Invalid command runtime limit',
    );
  }
  const [cmd, ...args] = spec.argv;
  const child = spawn(cmd, args, {
    cwd: spec.cwd,
    stdio: [spec.binding_id ? 'pipe' : 'ignore', 'pipe', 'pipe'],
    detached: true,
  });
  const stdin = child.stdin;
  if (stdin) {
    // The child can close its read end independently. Report write errors to
    // the caller without taking down the supervisor on a subsequent EPIPE.
    stdin.on('error', () => stdin.destroy());
    onInput(
      (data, eof) =>
        new Promise<void>((resolve, reject) => {
          check(stdin.writable && !stdin.writableNeedDrain, 'Command stdin closed or busy');
          const done = (err?: Error | null) => (err ? reject(err) : resolve());
          if (eof) stdin.end(data, 'utf8', done);
          else stdin.write(data, 'utf8', done);
        }),
    );
  }
  if (child.pid) hooks.started(child.pid);
  for (const stream of [child.stdout!, child.stderr!]) stream.setEncoding('utf8').on('data', hooks.emit);
  function kill(signal: NodeJS.Signals) {
    if (!child.pid) return;
    try {
      process.kill(-child.pid, signal);
    } catch {
      // The process group may have already exited.
    }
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
    // A descendant can ignore TERM and close its pipes before the leader exits.
    // Reap the remaining group even if close arrived before the grace timer.
    if (child.pid && (hooks.signal.aborted || spec.binding_id)) kill('SIGKILL');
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
  let input: Input | undefined;
  let shell: ((request: ShellRequest) => void) | undefined;
  let result: string | undefined;
  let before: Head | undefined;
  let size = 0;
  function wake() {
    for (const done of watchers) done();
  }
  function publish({ quota, usage, ...fields }: Record<string, any>) {
    if (status.agent && Array.isArray(quota)) {
      const windows = quotaWindows(quota);
      if (windows.length) jobs.recordQuota(status.agent, windows);
    }
    if (usage) fields.usage = tokenSnapshot(usage);
    if (!Object.keys(fields).length) return;
    Object.assign(status, fields);
    jobs.save(status);
    wake();
  }
  const approvals = new Approvals((approval_id) => publish({ approval_id }));
  const bound =
    spec.binding_id && spec.worker_socket
      ? new BoundApproval(spec.worker_socket, jid, spec.binding_id, publish)
      : undefined;
  let deadline: NodeJS.Timeout | undefined;
  function emit(text: string) {
    if (!text) return;
    let bytes = Buffer.from(text);
    if (status.kind === 'terminal') {
      // Rotate at UTF-8 chunk boundaries. Keep two segments with absolute byte
      // offsets so a long-running shell never stops showing fresh output.
      const segment = status.log_segment ?? 0;
      if (size - segment >= 8 * 1024 ** 2) {
        const old = status.log_start ?? 0;
        appendFileSync(jobs.log(jid, size), bytes, { flag: 'wx', mode: 0o600 });
        publish({ log_start: segment, log_segment: size });
        if (old !== segment) unlinkSync(jobs.log(jid, old));
      } else appendFileSync(jobs.log(jid, segment), bytes);
    } else {
      const left = 16 * 1024 ** 2 - size;
      if (left <= 0) return;
      bytes = bytes.subarray(0, left);
      appendFileSync(jobs.log(jid), bytes);
    }
    size += bytes.length;
    wake();
  }
  function stop() {
    if (!abort.signal.aborted && live(status.state)) {
      approvals.close();
      publish({ state: 'stopping', can_steer: false, approval_id: undefined, reviewing: undefined });
      abort.abort();
    }
  }
  const control = await listen(async (msg) => {
    if (msg.op === 'input') {
      check(
        spec.binding_id && status.kind === 'terminal' && status.state === 'running' && input,
        'Command is not running',
      );
      const { data, eof } = commandInput(msg.data, msg.eof);
      await input(data, eof);
      return true;
    }
    if (msg.op === 'approval') return approvals.handle(msg.key, msg.allow);
    if (msg.op === 'write' || msg.op === 'resize') {
      check(shell && status.state === 'running', 'Terminal is not running');
      shell(msg);
      return true;
    }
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
    activity: (entry) => {
      jobs.recordActivity(jid, entry);
      const recent = (status.activity ?? []).filter((item) => item.tool_use_id !== entry.tool_use_id);
      publish({ activity: [...recent.slice(-7), entry] });
    },
    recordInput: (text) => jobs.conversations.input(jid, text, now()),
    approve:
      spec.web && !spec.binding_id ? (request, signal) => approvals.request(request, signal) : undefined,
    approveNative: bound
      ? (request, signal) => bound.native(request, AbortSignal.any([signal, abort.signal]))
      : undefined,
    started: (pid) => {
      publish({ pid });
      if (status.kind === 'terminal' && spec.run_limit_sec !== undefined)
        deadline = setTimeout(() => {
          status.run_limit_exceeded = true;
          stop();
        }, spec.run_limit_sec * 1000);
    },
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
    // Capture a baseline only on the execution device. This is the change in
    // the shared tree over the job lifetime, not an attribution to the job.
    if (status.binding_id && !status.remote_target) before = await head(status.workspace ?? spec.cwd);
    if (spec.wait_for_approval) {
      check(bound && status.kind === 'terminal', 'Missing command approval channel');
      await bound.command(abort.signal);
    }
    if (spec.validate_binding) {
      const checkJob = { op: 'job.validate', id: jid, binding_id: status.binding_id };
      check(
        status.binding_id &&
          spec.worker_socket &&
          (await contact(spec.worker_socket, checkJob)) === true,
        'Bound job is no longer authorized',
      );
    }
    if (jobs.stopRequested(jid)) return stop();
    if (status.kind === 'agent') {
      if (spec.agent === 'ollama' && status.parent)
        spec.history = jobs.conversations.context(status.parent, spec.cwd);
      const { answer, session } = await runAgent(spec, hooks);
      if (abort.signal.aborted) return;
      check(typeof answer === 'string' && answer.length, 'No final answer from the agent');
      if (safeSession(session)) status.session = session;
      if (!size) emit(answer);
      result = Array.from(answer.slice(0, 120000)).slice(0, 60000).join('');
    } else if (status.interactive) {
      const { runShell } = await import('./shell.js');
      await runShell(
        spec,
        hooks,
        (handle) => {
          shell = handle;
        },
        () => {
          status.idle_timeout = true;
          stop();
        },
      );
    } else
      await terminal(spec, hooks, (handler) => {
        input = handler;
      });
    status.state = 'done';
  } catch (error) {
    if (!abort.signal.aborted) {
      status.state = 'failed';
      status.error = errorText(error);
      emit('\n' + status.error);
    }
  } finally {
    clearTimeout(deadline);
    bound?.close();
    if (before && status.pid) await saveHeadDelta(root, jid, status.workspace ?? spec.cwd, before);
    approvals.close();
    delete status.approval_id;
    delete status.reviewing;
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
