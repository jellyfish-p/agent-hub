import { id } from '../../packages/protocol/index.js';
import type { Binding, FileApproval } from '../../packages/protocol/jobs.js';
import { check, errorText, sha, validId } from '../../packages/storage/common.js';
import { live, now, type Jobs } from '../../packages/storage/jobs.js';
import type { Fields, Operation } from '../../packages/storage/operations.js';
import { type Bindings, permitsBoundAgent } from './bindings.js';

type Owner = { job_id?: string; turn_id?: string; request_id?: string; operation?: Operation };
type Commit = () => Fields | Promise<Fields>;
type Pending = Owner & {
  id: string;
  binding_id: string;
  action: string;
  action_digest: string;
  expires_at: number;
  state: 'pending' | 'reviewing' | 'allow';
  text: string;
  commit?: Commit;
};

// A suspected credential or environment dump stays on the encrypted Web route.
// Never redact a fragment and then approve the larger, undisclosed action.
function shareable(material: Fields) {
  const raw = JSON.stringify(material);
  return (
    Buffer.byteLength(raw) <= 16384 &&
    !/authorization|bearer\s|cookie|api[_-]?key|password|passwd|secret|token|private key|\.env\b|\benv(?:ironment)?\b|printenv|sk-[\w-]{8,}|gh[pousr]_|github_pat_|AKIA[A-Z0-9]{16}|:\/\/[^/\s]+:[^/\s]+@|\b[A-Za-z\d_+-]{40,}={0,2}\b/i.test(
      JSON.stringify(material, (key, value) =>
        key === 'expected_sha256' || key === 'dest_expected_sha256' || key === 'sha256'
          ? undefined
          : value,
      ),
    )
  );
}

export class Decisions {
  private queue = new Map<string, Pending>();
  private waiters = new Map<string, Set<() => void>>();

  waitFor(id: string, ms: number) {
    return new Promise<void>((resolve) => {
      const waiting = this.waiters.get(id) ?? new Set<() => void>();
      const finish = () => {
        clearTimeout(timer);
        waiting.delete(finish);
        if (!waiting.size) this.waiters.delete(id);
        resolve();
      };
      const timer = setTimeout(finish, ms);
      waiting.add(finish);
      this.waiters.set(id, waiting);
    });
  }
  private notify(id: string) {
    this.waiters.get(id)?.forEach((finish) => finish());
  }
  constructor(
    private store: Bindings,
    private jobs: Jobs,
  ) {}
  private current(p: Pending) {
    if (this.queue.get(p.id) !== p || now() >= p.expires_at) return false;
    try {
      const binding = this.store.get(p.binding_id);
      if (!p.job_id) return true;
      const job = this.jobs.status(p.job_id);
      return (
        live(job.state) &&
        job.binding_id === p.binding_id &&
        (p.action !== 'codex.approval' ||
          (job.permission === 'ask' && permitsBoundAgent(binding, job))) &&
        !this.jobs.stopRequested(job.id) &&
        (!p.turn_id || job.turn_id === p.turn_id)
      );
    } catch {
      return false;
    }
  }
  private settle(p: Pending, status: string, result: Fields = {}) {
    if (!this.queue.delete(p.id)) return { status: 'interrupted' };
    this.store.reviews.cancel(p.id);
    const value = { binding_id: p.binding_id, job_id: p.job_id, status, ...result };
    if (p.operation) this.store.operations.save(p.operation, value);
    this.notify(p.id);
    return value;
  }
  private decide(p: Pending, allow: boolean) {
    if (!this.current(p)) return this.settle(p, 'interrupted');
    if (!allow) return this.settle(p, 'denied');
    // A process must claim the decision from its live runner. No approval
    // material is needed after the decision and another click cannot win.
    p.state = 'allow';
    p.text = '';
    if (!p.commit) return { status: 'approved', job_id: p.job_id };
    try {
      const result = p.commit();
      if (result instanceof Promise) {
        return result.then(
          (value) => this.settle(p, 'done', value),
          (error) => this.settle(p, 'failed', { error: errorText(error) }),
        );
      }
      return this.settle(p, 'done', result);
    } catch (error) {
      return this.settle(p, 'failed', { error: errorText(error) });
    }
  }
  private async review(p: Pending, binding: Binding, material: Fields) {
    let outcome;
    try {
      outcome = await this.store.reviews.submit(
        p.id,
        p.action_digest,
        binding.fingerprint!,
        p.expires_at,
        material,
      );
    } catch {
      outcome = 'failed';
    }
    if (this.queue.get(p.id) !== p) return;
    if (!this.current(p)) this.settle(p, 'interrupted');
    else if (outcome === 'needs_user') {
      p.state = 'pending';
      if (p.operation) this.store.operations.save(p.operation, this.receipt(p));
      this.notify(p.id);
    } else if (outcome === 'failed') this.settle(p, 'failed', { error: 'Server review failed' });
    else await this.decide(p, outcome === 'allow');
  }
  private receipt(p: Pending) {
    return { binding_id: p.binding_id, job_id: p.job_id, approval_id: p.id, status: p.state };
  }
  open(
    binding: Binding,
    action: string,
    parameters: Fields,
    owner: Owner,
    commit?: Commit,
    manual = false,
  ) {
    check(
      this.queue.size < 128 && Object.keys(parameters).length,
      'Incomplete action or approval queue full',
    );
    const key = id(),
      expires_at = Math.min(binding.expires_at, now() + 600);
    const { goal, workspace, control_mode, binding_id } = binding;
    const material = { goal, workspace, control_mode, action, parameters: structuredClone(parameters) };
    const text = JSON.stringify({
      ...material,
      binding_id,
      ...owner,
      id: key,
      expires_at,
      ...(manual && parameters.scope === 'turn' && { turn_wide: true }),
    });
    const p: Pending = {
      ...owner,
      id: key,
      binding_id,
      action,
      action_digest: sha(text),
      expires_at,
      text,
      commit,
      state: binding.reviewer === 'server' && !manual && shareable(material) ? 'reviewing' : 'pending',
    };
    this.queue.set(key, p);
    if (p.state === 'reviewing')
      setImmediate(() => {
        if (this.current(p)) void this.review(p, binding, material);
      });
    return this.receipt(p);
  }
  sweep(close = false) {
    for (const p of this.queue.values())
      if (close || (!(p.commit && p.state === 'allow') && !this.current(p)))
        this.settle(p, 'interrupted');
  }
  stop(job: string) {
    for (const p of this.queue.values())
      if (p.job_id === job && !(p.commit && p.state === 'allow')) this.settle(p, 'interrupted');
  }
  // Operation approvals (files and stdin) are owned by the worker, not polled by the runner.
  fileApprovals(): FileApproval[] {
    this.sweep();
    return [...this.queue.values()]
      .filter((p) => p.operation && p.state === 'pending')
      .map(({ id, binding_id, action, action_digest, expires_at }) => ({
        id,
        binding_id,
        action,
        action_digest,
        expires_at,
      }));
  }
  web(action: string, args: Fields) {
    this.sweep();
    if (action === 'approval.list') {
      const binding = validId(args.binding_id);
      return [...this.queue.values()]
        .filter((p) => p.binding_id === binding && p.state !== 'allow')
        .map(({ id, action, job_id, state, expires_at, action_digest }) => ({
          id,
          action,
          job_id,
          state,
          expires_at,
          action_digest,
        }));
    }
    const p = this.queue.get(validId(args.id));
    check(p && p.state === 'pending', 'No pending manual approval');
    if (action === 'approval.get') {
      const start = args.cursor ?? 0;
      check(
        Number.isSafeInteger(start) && start >= 0 && start < p.text.length,
        'Invalid approval cursor',
      );
      let end = Math.min(start + 64000, p.text.length);
      if (end < p.text.length && /[\uD800-\uDBFF]/.test(p.text[end - 1])) end--;
      return {
        id: p.id,
        action_digest: p.action_digest,
        text: p.text.slice(start, end),
        next_cursor: end < p.text.length ? end : undefined,
      };
    }
    check(
      action === 'approval.decide' &&
        p.action_digest === args.action_digest &&
        typeof args.allow === 'boolean',
      'Invalid approval decision',
    );
    const result = this.decide(p, args.allow);
    function checked(value: Fields) {
      if (value.error) throw Error(String(value.error));
      return value;
    }
    return result instanceof Promise ? result.then(checked) : checked(result);
  }
  runner(args: Fields) {
    const job = this.jobs.status(args.id);
    check(job.binding_id && job.binding_id === args.binding_id, 'Mismatched bound job');
    if (args.op === 'native.open') {
      const binding = this.store.get(job.binding_id);
      check(
        permitsBoundAgent(binding, job) &&
          job.permission === 'ask' &&
          job.state === 'running' &&
          !this.jobs.stopRequested(job.id) &&
          args.turn_id &&
          job.turn_id === args.turn_id,
        'Inactive Codex turn',
      );
      check(
        args.detail && typeof args.detail === 'object' && !Array.isArray(args.detail) && args.request_id,
        'Incomplete native request',
      );
      return this.open(
        binding,
        'codex.approval',
        args.detail,
        { job_id: job.id, turn_id: args.turn_id, request_id: args.request_id },
        undefined,
        args.manual === true,
      );
    }
    const command = job.kind === 'terminal';
    const p = command
      ? [...this.queue.values()].find((item) => item.job_id === job.id && item.action === 'remote.exec')
      : this.queue.get(args.approval_id);
    if (!p || p.job_id !== job.id || p.request_id !== args.request_id) return { state: 'deny' };
    if (!this.current(p) || args.op.endsWith('.cancel')) {
      this.settle(p, 'interrupted');
      return { state: 'deny' };
    }
    check(args.op === (command ? 'command.poll' : 'native.poll'), 'Invalid Runner request');
    if (p.state === 'allow') this.settle(p, 'approved');
    return { state: p.state, approval_id: p.id };
  }
}
