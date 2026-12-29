import { fileURLToPath } from 'node:url';
import { check, validId } from '../../packages/storage/common.js';
import { type Jobs, live } from '../../packages/storage/jobs.js';
import { type Fields } from '../../packages/storage/operations.js';
import type { Binding, Catalog } from '../../packages/protocol/jobs.js';
import { listen } from '../../packages/transport/ipc.js';
import type { Profile } from '../../packages/transport/profile.js';
import { filePath } from '../../packages/storage/remote-path.js';
import { RemoteFiles } from '../../packages/storage/remote.js';
import { Controller } from '../../packages/transport/socket.js';
import { Bindings, permitsBoundAgent, permitsCommand } from './bindings.js';
import { Decisions } from './decisions.js';
export { boundPermission } from './bindings.js';

const entry = fileURLToPath(new URL('../mcp/control.js', import.meta.url));
const tools = [
  'capabilities',
  'remote_read',
  'remote_list',
  'remote_search',
  'remote_git_status',
  'read_job',
  'list_jobs',
  'wait_job',
  'stop_job',
  'agent_list',
  'agent_get',
  'agent_stop',
  'agent_wait',
  'agent_wait_many',
  'control_operation_get',
];
const actions = new Set([
  'catalog',
  'remote.read',
  'remote.list',
  'remote.context',
  'remote.git',
  'remote.search',
  'remote.edit',
  'remote.write',
  'remote.delete',
  'remote.move',
  'job.input',
  'remote.upload',
  'remote.exec',
  'job.list',
  'job.read',
  'job.stop',
  'agent.start',
  'agent.list',
  'agent.get',
  'agent.steer',
  'agent.stop',
  'control.operation.get',
]);
const mutating = new Set([
  'remote.edit',
  'remote.write',
  'remote.delete',
  'remote.move',
  'job.input',
  'remote.exec',
  'job.stop',
  'agent.start',
  'agent.steer',
  'agent.stop',
]);

export function boundTools(binding: Binding, catalog: Catalog) {
  const list = [...tools];
  if (binding.control_mode !== 'read-only')
    list.push('remote_edit', 'remote_write', 'remote_delete', 'remote_move');
  if (permitsCommand(binding)) list.push('remote_exec', 'job_input');
  if (
    catalog.agents.codex?.supports_steer &&
    catalog.agents.codex.permission_modes?.includes('read-only')
  )
    list.push('agent_spawn', 'agent_resume', 'quick_dispatch', 'agent_steer');
  return list;
}

export class Control {
  readonly store: Bindings;
  readonly files: RemoteFiles;
  readonly decisions: Decisions;
  readonly controller: Controller;
  private ipc?: Awaited<ReturnType<typeof listen>>;
  private interval?: NodeJS.Timeout;
  constructor(
    private cfg: Profile,
    project: string,
    state: string,
    private jobs: Jobs,
    config?: string,
  ) {
    this.files = new RemoteFiles(state);
    this.store = new Bindings(state, project, cfg, config);
    this.decisions = new Decisions(this.store, jobs);
    this.controller = new Controller(cfg);
  }
  async listen() {
    this.ipc = await listen(async (msg) => {
      if (msg.op === 'mcp') return this.forward(msg);
      if (msg.op === 'job.validate') {
        const binding = this.store.get(msg.binding_id);
        const job = checkRunnerJob(this.jobs, msg.binding_id, msg.id, true);
        if (job.kind === 'agent' && !permitsBoundAgent(binding, job)) return false;
        if (job.kind === 'terminal') {
          const { cwd } = this.jobs.spec(job.id);
          if (!permitsCommand(binding) || filePath(binding, cwd) !== cwd) return false;
        }
        return !this.jobs.stopRequested(job.id);
      }
      return this.decisions.runner(msg);
    });
  }
  online() {
    if (!this.interval) {
      this.store.operations.recover();
      this.interval = setInterval(() => {
        this.store.recheck();
        this.decisions.sweep();
      }, 1000);
      this.interval.unref();
    }
    this.store.recheck();
  }
  get socket() {
    check(this.ipc, 'Worker unavailable');
    return this.ipc.path;
  }
  close() {
    clearInterval(this.interval);
    this.decisions.sweep(true);
    this.ipc?.close();
    this.controller.close();
    this.store.operations.close();
  }
  async preflight(target: string, key: string) {
    validId(key);
    check(
      typeof target === 'string' && target !== this.cfg.name && Object.hasOwn(this.cfg.peers, target),
      'Unpaired target',
    );
    const catalog = await this.controller.remote.peer<Catalog>(target, 'catalog', { binding_id: key });
    const binding = catalog.binding;
    check(
      catalog.control_v1?.enabled &&
        binding?.binding_id === key &&
        binding.target === target &&
        binding.orchestrator === this.cfg.name,
      'Unable to verify control_v1 binding',
    );
    if (binding.control_mode === 'workspace' || binding.control_mode === 'full')
      check(
        typeof binding.allow_native_dev === 'boolean',
        'Target cannot verify native development permission',
      );
    let workspace_context: string | undefined;
    try {
      const context = await this.controller.remote.peer(target, 'remote.context', { binding_id: key });
      const text = context?.workspace_context;
      if (typeof text === 'string' && !text.includes('\0') && Buffer.byteLength(text) <= 8192)
        workspace_context = text;
    } catch {
      // Older workers have no context action. It is optional for orchestration.
    }
    return { binding, tools: boundTools(binding, catalog), workspace_context };
  }
  mcp(job: string, binding: Binding, tools: string[], workspace_context?: string) {
    return {
      command: process.execPath,
      args: [entry, this.socket, job, tools.join(','), binding.target],
      tools,
      target: binding.target,
      workspace: binding.workspace,
      workspace_context,
    };
  }
  file(actor: string, binding: Binding, action: string, args: Fields) {
    if (action === 'remote.git' && args.mode === 'committed')
      checkRunnerJob(this.jobs, binding.binding_id, args.job_id);
    if (!['remote.write', 'remote.edit', 'remote.delete', 'remote.move'].includes(action))
      return this.files.query(binding, action, args);
    return this.store.operations.run(actor, action, args, async (operation) => {
      const frozen = this.files.prepare(binding, action, args);
      const commit = () => this.files.commit(this.store.get(binding.binding_id), frozen);
      if (binding.control_mode === 'yolo') return commit();
      const { action: kind, binding_id: scope, ...parameters } = frozen;
      check(scope === binding.binding_id, 'Mismatched write binding');
      const evidence: Fields = parameters;
      if (kind === 'remote.edit') delete evidence.content;
      return this.decisions.open(binding, action, evidence, { operation }, commit);
    });
  }
  private async forward({ id, action, args }: Fields) {
    check(actions.has(action), 'Unavailable MCP action');
    const job = this.jobs.status(id);
    const binding = job.remote_target;
    check(binding && job.state === 'running' && !this.jobs.stopRequested(id), 'Inactive orchestrator');
    check(
      args &&
        args.files === undefined &&
        args.local_paths === undefined &&
        args.device === undefined &&
        args.target === undefined &&
        args.workspace === undefined &&
        args.binding_id === undefined,
      'Conflicting routing context',
    );
    const request = { ...args, binding_id: binding.binding_id, parent_job: id };
    const remote = this.controller.remote;
    // Never send agent.start to a legacy worker. The dedicated envelope
    // fails closed even when the receiver changes version after preflight.
    if (mutating.has(action)) return remote.mutate(binding.target, action, request);
    return remote.peer(binding.target, 'control.call', { ...request, method: action });
  }
}

export function checkBoundArgs(args: Fields) {
  check(
    !args.files?.length &&
      !args.local_paths &&
      !args.native_session &&
      !args.remote_target &&
      !args.images,
    'Local attachments and native sessions are unavailable in strict remote mode',
  );
}

export function checkRunnerJob(jobs: Jobs, key: string, id: string, requireLive = false) {
  const job = jobs.status(id);
  check(
    job.binding_id === key && (!requireLive || live(job.state)),
    'Job is outside the active binding',
  );
  return job;
}
