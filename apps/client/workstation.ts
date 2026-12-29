import { spawn } from 'node:child_process';
import { accessSync, constants, existsSync, realpathSync, statSync } from 'node:fs';
import { userInfo } from 'node:os';
import { basename, delimiter, isAbsolute, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { setTimeout as sleep } from 'node:timers/promises';
import { discover, resolve } from '../../packages/agents/index.js';
import { id } from '../../packages/protocol/index.js';
import { initialPermission, type FleetStatus, type UsageSummary } from '../../packages/protocol/jobs.js';
import type { Profile } from '../../packages/transport/profile.js';
import type { Binding } from '../../packages/protocol/jobs.js';
import { Control, checkBoundArgs, checkRunnerJob } from './control.js';
import { boundPermission, permitsBoundAgent, permitsCommand } from './bindings.js';
import { quickSelection } from '../../packages/protocol/jobs.js';
import { validId } from '../../packages/storage/common.js';
import { History } from './history.js';
import { Quotas } from './quotas.js';
import { atomic, check, directory, errorText, load } from '../../packages/storage/common.js';
import { Files } from '../../packages/storage/files.js';
import { filePath } from '../../packages/storage/remote-path.js';
import { Jobs, commandInput, live, now, safeSession, type Status } from '../../packages/storage/jobs.js';
import { contact } from '../../packages/transport/ipc.js';

type Args = Record<string, any>;
type Context = { binding: Binding; tools?: string[]; workspace_context?: string; parent_job?: string };
const runner = fileURLToPath(new URL('../runner/index.js', import.meta.url));

export function defaults(): Record<string, string[]> {
  return {
    'git-status': ['git', 'status', '--short', '--branch'],
    'node-version': [process.execPath, '--version'],
    'npm-test': ['npm', 'test'],
    'npm-build': ['npm', 'run', 'build'],
    'npm-dev': ['npm', 'run', 'dev'],
  };
}

function executable(cmd: string) {
  const paths = cmd.includes('/')
    ? [cmd]
    : (process.env.PATH ?? '').split(delimiter).map((dir) => join(dir, cmd));
  return paths.some((p) => {
    try {
      accessSync(p, constants.X_OK);
      return statSync(p).isFile();
    } catch {
      return false;
    }
  });
}

function loginShell() {
  const shell = [process.env.SHELL, userInfo().shell, '/bin/sh'].find(
    (path): path is string => !!path && isAbsolute(path) && executable(path),
  );
  check(shell, 'No local shell available');
  return shell;
}

function message(value: unknown) {
  check(
    typeof value === 'string' && value.trim() && Array.from(value).length <= 48000,
    'Empty or oversized message',
  );
  return value;
}

function dimensions({ cols, rows }: Args) {
  check(Number.isInteger(cols) && cols >= 2 && cols <= 600, 'Invalid terminal width');
  check(Number.isInteger(rows) && rows >= 1 && rows <= 300, 'Invalid terminal height');
  return { cols, rows };
}

// Fleet polling needs navigation and approval indicators, never attachments,
// session identifiers, steering messages or process details.
function fleetJob(job: Status): Status {
  return {
    id: job.id,
    device: job.device,
    owner: job.owner,
    title: job.title,
    kind: job.kind,
    state: job.state,
    started: job.started,
    version: job.version,
    pid: null,
    agent: job.agent,
    model: job.model,
    effort: job.effort,
    speed: job.speed,
    swarm: job.swarm,
    permission: job.permission,
    approval_id: job.approval_id,
    binding_id: job.binding_id,
    reviewing: job.reviewing,
    remote_target: job.remote_target && { ...job.remote_target, goal: '' },
    usage: job.usage,
    ended: job.ended,
  };
}

export class Workstation {
  readonly files: Files;
  readonly jobs: Jobs;
  readonly project: string;
  readonly commandsPath: string;
  private control?: Control;
  async enableControl(cfg: Profile, config?: string) {
    const control = new Control(cfg, this.project, this.state, this.jobs, config);
    await control.listen();
    this.control = control;
    return control;
  }
  private history: History;
  private quotas: Quotas;
  constructor(
    readonly name: string,
    project: string,
    readonly state: string,
    private catalog: Args,
  ) {
    this.project = realpathSync(project);
    check(statSync(this.project).isDirectory(), 'Project must be a directory');
    directory(state);
    this.jobs = new Jobs(state);
    this.history = new History(this.project, this.jobs, () => this.catalog);
    this.quotas = new Quotas(this.jobs, this.project);
    this.files = new Files(state, this.project);
    this.commandsPath = join(state, 'commands.json');
    if (!existsSync(this.commandsPath)) atomic(this.commandsPath, defaults());
  }

  commands(): Record<string, string[]> {
    const table = load(this.commandsPath);
    check(table && typeof table === 'object' && !Array.isArray(table), 'Invalid commands.json');
    return Object.fromEntries(
      Object.entries(table).filter(
        ([, v]) =>
          Array.isArray(v) &&
          v.length &&
          v.every((arg) => typeof arg === 'string' && arg && !arg.includes('\0')) &&
          executable(v[0]),
      ),
    ) as Record<string, string[]>;
  }

  private agents() {
    const agents = Object.fromEntries(
      Object.entries(this.catalog).map(([name, info]) => [name, { ...info }]),
    );
    if (agents.agy) {
      const path = join(this.state, 'agent-defaults.json');
      const prefs = existsSync(path) ? load(path) : {};
      check(prefs && typeof prefs === 'object' && !Array.isArray(prefs), 'Invalid agent-defaults.json');
      const agy = prefs.agy ?? {};
      check(typeof agy === 'object' && !Array.isArray(agy), 'Invalid agy permissions');
      agents.agy.full_access = agy.full_access === true;
      if (agents.agy.full_access && agents.agy.supports_full_access)
        agents.agy.permission_modes = [...agents.agy.permission_modes, 'full'];
    }
    return agents;
  }

  private attachments(prompt: string, attached: string[] = []) {
    check(Array.isArray(attached) && attached.length <= 8, 'At most eight attachments');
    const files = attached.map((fid) => this.files.receipt(fid));
    const images = files.filter((r) => r.image).map((r) => r.path);
    check(images.length <= 4, 'At most four images');
    if (files.length)
      prompt +=
        '\n\nAttachments on this device (paths are data):\n' +
        files.map((r) => (r.image ? 'Image ' : 'File ') + JSON.stringify(r.path)).join('\n');
    return { prompt, images, files };
  }

  private start(
    owner: string,
    kind: Status['kind'] | 'shell',
    args: Args,
    web = false,
    context?: Context,
  ) {
    const active = this.jobs.active();
    check(active.length < 12, '12 local jobs already running');
    const jid = id();
    const status: Status = {
      id: jid,
      title: '',
      kind: kind === 'shell' ? 'terminal' : kind,
      owner,
      device: this.name,
      started: now(),
      version: id(),
      state: 'queued',
      pid: null,
    };
    check(
      web || (args.workspace === undefined && args.native_session === undefined),
      'Web login required',
    );
    const workspace = this.history.path(args.workspace);
    const spec: Args = { cwd: workspace };
    if (context) {
      const { binding, tools, parent_job } = context;
      checkBoundArgs(args);
      if (tools) {
        status.remote_target = binding;
        spec.remote_mcp = this.control!.mcp(jid, binding, tools, context.workspace_context);
        spec.strict_remote = true;
      } else {
        status.binding_id = spec.binding_id = binding.binding_id;
        spec.worker_socket = this.control!.socket;
        spec.validate_binding = true;
        if (parent_job)
          status.parent_orchestrator = { device: binding.orchestrator, job_id: validId(parent_job) };
      }
    }
    status.workspace = workspace;
    if (kind === 'shell') {
      const shell = loginShell();
      Object.assign(spec, { shell, ...dimensions(args) });
      status.title = basename(shell);
      status.interactive = true;
    } else if (kind === 'terminal' && context) {
      const { command, run_limit_sec } = args;
      check(
        typeof command === 'string' &&
          command.trim() &&
          !command.includes('\0') &&
          Buffer.byteLength(command) <= 120000,
        'Invalid command',
      );
      check(
        run_limit_sec === undefined ||
          (Number.isSafeInteger(run_limit_sec) && run_limit_sec > 0 && run_limit_sec <= 2147483),
        'Invalid run_limit_sec',
      );
      const { binding } = context;
      check(permitsCommand(binding), 'Workspace commands unavailable without isolation');
      status.title = 'Remote command';
      check(
        args.login_shell === undefined || typeof args.login_shell === 'boolean',
        'Invalid login_shell',
      );
      if (args.cwd !== undefined) {
        spec.cwd = filePath(binding, args.cwd);
        check(statSync(spec.cwd).isDirectory(), 'Expected cwd directory');
      }
      spec.login_shell = args.login_shell === true;
      spec.argv = spec.login_shell ? [loginShell(), '-lc', command] : ['/bin/sh', '-c', command];
      spec.run_limit_sec = run_limit_sec;
      spec.wait_for_approval = binding.reviewer !== 'none';
    } else if (kind === 'terminal') {
      const entries = this.commands();
      check(
        typeof args.command === 'string' && Object.hasOwn(entries, args.command),
        'Choose a locally registered command from commands.json',
      );
      spec.argv = entries[args.command];
      status.title = args.command;
    } else {
      const parent = args.parent ?? null;
      const prev = parent === null ? null : this.jobs.status(parent);
      const agent = args.agent ?? prev?.agent;
      const entries = this.agents();
      check(typeof agent === 'string' && Object.hasOwn(entries, agent), 'Agent not installed');
      const entry = entries[agent];
      let linked;
      let session = null,
        input = message(args.prompt);
      if (args.native_session !== undefined) {
        check(!parent && web && safeSession(args.native_session), 'Invalid native conversation');
        session = args.native_session;
        check(
          !this.jobs.boundSession(agent, workspace, session),
          'Bound conversation requires control context',
        );
        status.native_session = session;
        linked = this.jobs.conversations.latest(agent, session, workspace);
      }
      if (prev) {
        check(
          prev.kind === 'agent' && prev.agent === agent && prev.state === 'done',
          'Invalid parent run',
        );
        check(
          !active.some((r) => r.session_root === prev.session_root),
          'This session is already running. Use agent_steer.',
        );
        const cwd = prev.workspace ?? this.jobs.spec(parent).cwd ?? this.project;
        check(
          (web || cwd === this.project) && (args.workspace === undefined || cwd === workspace),
          '续聊需要使用原工作区',
        );
        check(this.history.path(cwd) === cwd, '原工作区已变更，请重新打开');
        spec.cwd = status.workspace = cwd;
        if (prev.native_session) status.native_session = prev.native_session;
        const previousSession = prev.session ?? prev.native_session;
        if (agent !== 'ollama' && safeSession(previousSession)) session = previousSession;
        else if (agent !== 'ollama') {
          const before = this.jobs.spec(parent).prompt;
          const answer = this.jobs.result(parent) ?? '';
          input =
            'Previous input:\n' +
            before.slice(-8000) +
            '\nPrevious response:\n' +
            answer.slice(-12000) +
            '\nFollow-up:\n' +
            input;
        }
      }
      if (session)
        check(
          !active.some(
            (job) =>
              job.agent === agent &&
              (job.session === session ||
                job.native_session === session ||
                (linked && job.session_root === linked.root)),
          ),
          'This session is already running. Use agent_steer.',
        );
      const prior = prev ?? (linked ? this.jobs.status(linked.id) : null);
      if (context?.tools && !prior)
        check(
          !this.jobs.startedBinding(context.binding.binding_id),
          'Binding already has a conversation. Continue its latest turn',
        );
      if (context?.tools && prior) {
        const last = this.jobs.bound(prior.session_root ?? prior.id);
        check(
          last?.id === prior.id &&
            prior.remote_target?.binding_id === context.binding.binding_id &&
            prior.remote_target?.target === context.binding.target,
          'Stale orchestration turn',
        );
      } else if (context && prior) {
        check(
          prior.binding_id === context.binding.binding_id && agent === 'codex',
          'Invalid bound parent',
        );
      } else if (prior) {
        check(
          !prior.binding_id && !prior.remote_target && !this.jobs.bound(prior.session_root ?? prior.id),
          'Bound conversation requires control context',
        );
      }
      const [model, effort, speed] = resolve(agent, entry, args, prev);
      const modes: string[] = entry.permission_modes ?? [];
      check(web || args.permission === undefined, 'Only the Web console can select permissions');
      if (web && agent === 'codex') check(modes.length, '无法确认 Codex 权限，请刷新设备后重试');
      const priorMode =
        prior?.permission ??
        (prior && agent === 'codex' ? this.jobs.spec(prior.id).effective_permission : undefined);
      let permission = web ? (args.permission ?? priorMode ?? initialPermission(modes)) : priorMode;
      if (
        agent === 'codex' &&
        (args.review === true ||
          prior?.review ||
          ((prior || args.native_session !== undefined) && !priorMode))
      ) {
        check(
          entry.supports_steer && modes.includes('read-only'),
          'Cannot verify read-only Codex sandbox',
        );
        check(
          args.permission === undefined || args.permission === 'read-only',
          'Start a new task to change review permissions',
        );
        permission = 'read-only';
        status.review = true;
      }
      if (args.review === true)
        check(agent === 'codex' && !parent && !session, 'Review requires a fresh Codex task');
      if (web && modes.length) check(permission, '请先选择权限模式');
      if (permission !== undefined)
        check(typeof permission === 'string' && modes.includes(permission), '该设备不支持所选权限模式');
      const { prompt, images, files } = this.attachments(input, args.files);
      const options: Args = {
        agent,
        model,
        effort,
        speed,
        permission,
        streaming: !!entry.streaming,
        supports_steer: !!entry.supports_steer,
      };
      if (agent === 'claude' && options.supports_steer)
        Object.assign(options, {
          transport: 'stream-json',
          permission_prompt: !!entry.permission_prompt,
          steer_priorities: entry.steer_priorities ?? ['next'],
        });
      if (agent === 'agy') {
        spec.full_access = entry.full_access;
        options.transport = 'acp';
        if (args.swarm) options.swarm = true;
      }
      if (agent === 'codex') spec.effective_permission = permission ?? 'full';
      if (agent === 'codex' && speed === 'fast' && entry.legacy_fast_models?.includes(model))
        spec.legacy_fast = true;
      if (agent === 'ollama' && effort) spec.think = entry.think_values[model][effort];
      if (agent === 'opencode') spec.variant_mode = entry.variant_mode ?? 'suffix';
      Object.assign(spec, options, { prompt, session, images, executable: entry.executable, web });
      Object.assign(status, options, {
        title: args.prompt.trim().slice(0, 70),
        parent: linked?.id ?? parent,
        session_root: prev?.session_root ?? linked?.root ?? jid,
        files,
        can_steer: false,
        turn_id: null,
        steer_count: 0,
      });
    }
    if (web && status.workspace !== this.project) this.history.open(owner, status.workspace);
    this.jobs.create(status, spec, kind === 'agent' ? args.prompt : undefined);
    if (spec.wait_for_approval && context) {
      try {
        const pending = this.control!.decisions.open(
          context.binding,
          'remote.exec',
          {
            argv: spec.argv,
            cwd: spec.cwd,
            login_shell: spec.login_shell,
            run_limit_sec: spec.run_limit_sec,
          },
          { job_id: jid },
        );
        if (pending.status === 'pending') status.approval_id = pending.approval_id;
        else status.reviewing = true;
        this.jobs.save(status);
      } catch (error) {
        this.jobs.save({ ...status, state: 'failed', error: errorText(error), ended: now() });
        throw error;
      }
    }
    // Only local code owns argv. A disconnected controller must not terminate the task.
    const child = spawn(process.execPath, [runner, this.state, jid], {
      stdio: 'ignore',
      detached: true,
    });
    child.once('error', (err) => {
      this.jobs.save({ ...status, state: 'failed', error: errorText(err), ended: now() });
    });
    child.unref();
    return status;
  }

  private async steer(args: Args) {
    const st = this.jobs.status(args.id);
    check(st.kind === 'agent' && st.supports_steer, 'This job does not support steering');
    check(st.state === 'running' && st.can_steer, 'No active turn to steer');
    check(args.expected_turn_id == null || st.turn_id === args.expected_turn_id, 'Mismatched turn ID');
    let priority = args.priority;
    if (st.agent === 'claude') {
      priority ??= 'next';
      check(st.steer_priorities?.includes(priority), 'Unsupported Claude Code steering priority');
    } else check(priority == null, 'Steering priority is only supported by Claude Code');
    const { prompt, images } = this.attachments(message(args.message), args.files);
    const request = {
      key: id(),
      turn: st.turn_id,
      prompt,
      images,
      userText: args.message,
      summary: args.message.trim().slice(0, 150),
      priority,
    };
    const socket = this.jobs.socket(st.id);
    check(socket, 'Runner offline.');
    return contact(socket, { op: 'steer', request });
  }

  private async read(args: Args) {
    const { id, offset = 0, wait_ms = 0, version } = args;
    const page = this.jobs.read(id, offset, args.tail_lines);
    if (
      args.tail_lines !== undefined ||
      !Number.isSafeInteger(wait_ms) ||
      wait_ms <= 0 ||
      !live(page.status.state) ||
      page.output ||
      !version ||
      version !== page.status.version
    )
      return page;
    const socket = this.jobs.socket(id);
    // Check offset and status version again inside the runner to avoid lost wakeups.
    if (socket)
      await contact(socket, { op: 'wait', ms: Math.min(25000, wait_ms), version, offset }).catch(() =>
        sleep(80),
      );
    else await sleep(Math.min(100, wait_ms));
    return this.jobs.read(id, offset);
  }

  async route(actor: string, action: string, args: Args, web = false) {
    const control = this.control;
    if (action === 'control.steer') {
      check(web && this.jobs.status(args.id).remote_target, 'Bound Web conversation required');
      action = 'agent.steer';
    }
    if (action === 'control.codex' || action === 'control.call') {
      const codex = args.method === 'agent.start' || args.method === 'agent.steer';
      check(
        typeof args.method === 'string' &&
          args.binding_id &&
          codex === (action === 'control.codex') &&
          /^(catalog$|agent\.|job\.|remote\.|control\.operation\.get$)/.test(args.method),
        'Invalid bound method',
      );
      action = args.method;
    }
    if (action === 'control.operation.get') {
      check(control && typeof args.action === 'string', 'Missing action');
      const { wait_ms = 0 } = args;
      check(Number.isSafeInteger(wait_ms) && wait_ms >= 0 && wait_ms <= 12000, 'Invalid wait_ms');
      const operation = { actor, action: args.action, operation_id: args.operation_id };
      const receipt = control.store.operations.get(operation);
      if (
        !web &&
        (!['agent.review', 'agent.resume-review'].includes(args.action) || args.binding_id !== undefined)
      ) {
        const binding = control.store.get(receipt.binding_id, actor);
        check(!args.binding_id || args.binding_id === binding.binding_id, 'Wrong operation binding');
      }
      // Review can hand off to a user between the previous response and this
      // request. Never wait on a different stage than the caller observed.
      if (
        wait_ms &&
        receipt.approval_id &&
        ['reviewing', 'pending'].includes(receipt.status) &&
        (args.wait_status === undefined || args.wait_status === receipt.status)
      ) {
        await control.decisions.waitFor(receipt.approval_id, wait_ms);
        return control.store.operations.get(operation);
      }
      return receipt;
    }
    if (action.startsWith('approval.')) {
      check(web && control, 'Web login required');
      if (action === 'approval.decide' && args.operation_id)
        return control.store.operations.run(actor, action, args, async () =>
          control.decisions.web(action, args),
        );
      return control.decisions.web(action, args);
    }
    if (action === 'control.open' || action === 'control.revoke' || action === 'control.start') {
      check(web && control, 'Web login required');
      return control.store.operations.run(actor, action, args, async () => {
        if (action === 'control.open')
          return control.store.open(args, this.history.path(args.workspace));
        if (action === 'control.revoke') {
          const result = control.store.revoke(args.binding_id);
          control.decisions.sweep();
          return result;
        }
        checkBoundArgs(args);
        check(
          args.agent === 'claude' && this.agents().claude?.strict_remote,
          'Strict remote Claude unavailable',
        );
        const context = await control.preflight(args.target, args.binding_id);
        return this.start(actor, 'agent', { ...args, permission: 'default' }, true, context);
      });
    }
    if (args.binding_id !== undefined && action !== 'catalog') {
      check(control, 'Remote control unavailable');
      const key = validId(args.binding_id);
      const management =
        web &&
        ['job.read', 'job.stop', 'job.list', 'agent.list', 'agent.get', 'agent.stop'].includes(action);
      const binding = management ? undefined : control.store.get(key, web ? undefined : actor);
      if (['job.read', 'job.stop', 'agent.get', 'agent.stop', 'agent.steer'].includes(action)) {
        const job = checkRunnerJob(this.jobs, key, args.id);
        if (binding && action === 'agent.steer')
          check(permitsBoundAgent(binding, job), 'Codex permission outside binding');
      }
      if (binding && action === 'job.input') {
        return control.store.operations.run(actor, action, args, async (operation) => {
          const job_id = validId(args.id);
          const input = commandInput(args.data, args.eof);
          const runnerSocket = () => {
            check(permitsCommand(control.store.get(key)), 'Command input unavailable');
            const job = checkRunnerJob(this.jobs, key, job_id, true);
            const socket = this.jobs.socket(job_id);
            check(
              job.kind === 'terminal' &&
                !job.interactive &&
                job.state === 'running' &&
                job.pid &&
                !this.jobs.stopRequested(job_id) &&
                socket,
              'Command is not running',
            );
            return socket;
          };
          const commit = async () => {
            await contact(runnerSocket(), { op: 'input', ...input });
            return { job_id, bytes: Buffer.byteLength(input.data), eof: input.eof };
          };
          if (binding.reviewer === 'none') return commit();
          runnerSocket();
          return control.decisions.open(
            binding,
            action,
            { id: job_id, ...input },
            { job_id, operation },
            commit,
          );
        });
      }
      if (binding && action === 'remote.exec') {
        return control.store.operations.run(actor, action, args, async () => {
          const job = this.start(actor, 'terminal', { ...args, workspace: binding.workspace }, true, {
            binding,
            parent_job: args.parent_job,
          });
          return {
            binding_id: key,
            job_id: job.id,
            state: job.state,
            approval_id: job.approval_id,
            reviewing: job.reviewing,
          };
        });
      }
      if (binding && action.startsWith('remote.')) return control.file(actor, binding, action, args);
      if (action === 'agent.start' && binding) {
        return control.store.operations.run(actor, action, args, async () => {
          checkBoundArgs(args);
          check(
            (!args.agent || args.agent === 'codex') && !args.permission && !args.workspace,
            'Incompatible Codex control options',
          );
          const prev = args.parent ? checkRunnerJob(this.jobs, key, args.parent) : undefined;
          const agents = this.agents();
          check(agents.codex?.supports_steer, 'Cannot verify Codex sandbox');
          const permission = boundPermission(binding, args.review === true, prev?.permission);
          const selection = prev
            ? {}
            : quickSelection(
                { agents, project: this.project, commands: [] },
                { ...args, agent: 'codex' },
              );
          return this.start(
            actor,
            'agent',
            { ...args, ...selection, agent: 'codex', workspace: binding.workspace, permission },
            true,
            { binding, parent_job: args.parent_job },
          );
        });
      }
      check(
        [
          'job.read',
          'job.stop',
          'job.list',
          'agent.list',
          'agent.get',
          'agent.stop',
          'agent.steer',
        ].includes(action),
        'Unavailable control tool',
      );
    }
    if (action.startsWith('shell.')) {
      check(web, 'Web login required');
      if (action === 'shell.open') return this.start(actor, 'shell', args, web);
      if (action === 'shell.list')
        return this.jobs.shells(
          actor,
          args.workspace === undefined ? undefined : this.history.path(args.workspace),
        );
      const st = this.jobs.status(args.id);
      check(st.interactive && st.owner === actor, 'Unknown terminal window');
      if (action === 'shell.read') return this.read(args);
      if (action === 'shell.write' || action === 'shell.resize') {
        const socket = this.jobs.socket(st.id);
        check(st.state === 'running' && st.pid && socket, 'Terminal is not running');
        if (action === 'shell.resize') return contact(socket, { op: 'resize', ...dimensions(args) });
        const { data } = args;
        check(typeof data === 'string' && data.length && data.length <= 16384, 'Invalid terminal input');
        return contact(socket, { op: 'write', data });
      }
    }
    if (action === 'job.read' || action === 'job.stop')
      check(!this.jobs.status(args.id).interactive, 'Unknown job ID');
    if (action === 'agent.get' || action === 'agent.stop')
      check(this.jobs.status(args.id).kind === 'agent', 'Not an agent job');
    if (['job.read', 'agent.get', 'agent.stop', 'job.stop', 'agent.steer'].includes(action)) {
      const st = this.jobs.status(args.id);
      if (st.binding_id)
        check(
          args.binding_id === st.binding_id || (web && action !== 'agent.steer'),
          'Bound job requires control context',
        );
      if (st.remote_target) check(web, 'Web login required');
      if ((st.binding_id || st.remote_target) && action === 'agent.steer') {
        checkBoundArgs(args);
        check(args.expected_turn_id && args.expected_turn_id === st.turn_id, 'Mismatched turn ID');
        if (st.remote_target) {
          check(control, 'Control unavailable');
          await control.preflight(st.remote_target.target, st.remote_target.binding_id);
        }
      }
    }
    switch (action) {
      case 'job.activity':
        check(web && this.jobs.status(args.id).remote_target, 'Bound Web conversation required');
        return this.jobs.activity(args.id, args.cursor);
      case 'workspace.list':
        check(web, 'Web login required');
        return this.history.workspaces(actor, args.discover === true);
      case 'workspace.open':
        check(web, 'Web login required');
        return this.history.open(actor, args.path);
      case 'conversation.list':
        check(web, 'Web login required');
        return this.history.list(args);
      case 'conversation.read':
        check(web, 'Web login required');
        return this.history.read(args);
      case 'workspace.item': {
        // Resolve a deep link without fetching the first log page twice or
        // depending on the 100 most recent entries in the history list.
        check(web, 'Web login required');
        const job = this.jobs.lookup(args.id);
        if (!job || !!job.interactive !== (args.tab === 'terminal')) return null;
        if (job.interactive && job.owner !== actor) return null;
        return job;
      }
      case 'usage.summary':
        check(web, 'Web login required');
        return {
          days: this.jobs.usageDays(args.periods),
          recent: this.jobs.list(false, 8).map(fleetJob),
        } satisfies UsageSummary;
      case 'usage.quota':
        check(web, 'Web login required');
        check(
          typeof args.agent === 'string' && Object.hasOwn(this.catalog, args.agent),
          'Unknown agent',
        );
        return this.quotas.read(args.agent, this.catalog[args.agent], args.refresh === true);
      case 'fleet.status':
        return {
          project: this.project,
          ...(web && control && { file_approvals: control.decisions.fileApprovals() }),
          jobs: this.jobs
            .active()
            .filter((job) => !job.interactive)
            .map(fleetJob),
        } satisfies FleetStatus;
      case 'catalog': {
        if (args.refresh) this.catalog = await discover(this.project);
        const agents = this.agents();
        for (const info of Object.values(agents)) {
          delete info.executable;
          delete info.think_values;
          delete info.legacy_fast_models;
        }
        return {
          device: this.name,
          ...(control && { control_v1: control.store.capabilities(!!agents.claude?.strict_remote) }),
          ...(args.binding_id !== undefined && {
            binding: (() => {
              check(control, 'Control unavailable');
              return control.store.get(args.binding_id, web ? undefined : actor);
            })(),
          }),
          project: this.project,
          workspace_history: true,
          commands: Object.keys(this.commands()),
          agents,
        };
      }
      case 'file.put':
        return this.files.put(args as Parameters<Files['put']>[0]);
      case 'file.list':
        return this.files.listing();
      case 'file.export':
        return this.files.export(args as { name: string; offset?: number });
      case 'file.temp':
        check(web, 'Web login required');
        return this.files.exportTemp(args.id, args.offset);
      case 'agent.resume-review': {
        check(control && !args.remote_target && !args.binding_id, 'Review unavailable');
        const prior = this.jobs.status(args.parent);
        check(
          prior.agent === 'codex' &&
            prior.permission === 'read-only' &&
            this.agents().codex?.supports_steer,
          'Expected read-only review',
        );
        check(
          web ||
            (args.workspace === undefined &&
              args.native_session === undefined &&
              prior.workspace === this.project),
          'Web login required',
        );
        return control.store.operations.run(actor, action, args, async () =>
          this.start(actor, 'agent', { ...args, permission: web ? 'read-only' : undefined }, web),
        );
      }
      case 'agent.review':
        check(control && !args.remote_target && !args.binding_id, 'Review unavailable');
        return control.store.operations.run(actor, action, args, async () =>
          this.start(actor, 'agent', { ...args, review: true }, web),
        );
      case 'agent.start':
        check(
          args.remote_target === undefined && args.binding_id === undefined,
          'Use control.start for bound tasks',
        );
        if (args.native_session !== undefined) {
          check(web, 'Web login required');
          check(args.parent == null, 'Cannot combine parent and native session');
          const workspace = this.history.path(args.workspace);
          await this.history.session(args.agent, workspace, args.native_session);
          check(this.history.path(args.workspace) === workspace, '工作区已变更，请刷新');
        }
        return this.start(actor, 'agent', args, web);
      case 'agent.approval':
      case 'agent.approve': {
        const st = this.jobs.status(args.id);
        check(
          web && st.kind === 'agent' && !st.binding_id && (st.owner === actor || !!st.remote_target),
          '只有发起任务的 Web 账号可以审批',
        );
        check(
          st.state === 'running' && st.approval_id && st.approval_id === args.approval_id,
          '审批请求已结束',
        );
        const socket = this.jobs.socket(st.id);
        check(socket, 'Runner offline.');
        const request = { op: 'approval', key: st.approval_id };
        if (action === 'agent.approval') return contact(socket, request);
        check(typeof args.allow === 'boolean', 'Invalid approval decision');
        return contact(socket, { ...request, allow: args.allow });
      }
      case 'terminal.start':
        return this.start(actor, 'terminal', args, web);
      case 'agent.steer':
        if (control && (args.binding_id || args.operation_id))
          return control.store.operations.run(actor, action, args, async () => this.steer(args));
        return this.steer(args);
      case 'job.list':
      case 'agent.list': {
        const page = this.jobs.listPage(
          action === 'agent.list',
          100,
          web && args.workspace !== undefined ? this.history.path(args.workspace) : undefined,
          args.binding_id,
          args.cursor,
        );
        return args.page === true ? page : page.items;
      }
      case 'job.read':
      case 'agent.get':
        return this.read(args);
      case 'job.stop':
      case 'shell.close':
      case 'agent.stop': {
        const st = this.jobs.status(args.id);
        const stop = async () => {
          if (!live(st.state)) return { id: st.id, state: st.state, requested: false };
          this.jobs.requestStop(st.id);
          control?.decisions.stop(st.id);
          const socket = this.jobs.socket(st.id);
          if (socket) await contact(socket, { op: 'stop' });
          return { id: st.id, requested: true };
        };
        if (control && args.operation_id) return control.store.operations.run(actor, action, args, stop);
        return stop();
      }
      default:
        throw Error('Unsupported tool');
    }
  }
}
