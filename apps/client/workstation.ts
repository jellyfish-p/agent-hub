import { spawn } from 'node:child_process';
import { accessSync, constants, existsSync, realpathSync, statSync } from 'node:fs';
import { delimiter, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { setTimeout as sleep } from 'node:timers/promises';
import { discover, resolve } from '../../packages/agents/index.js';
import { id } from '../../packages/protocol/index.js';
import { atomic, check, directory, errorText, load } from '../../packages/storage/common.js';
import { Files } from '../../packages/storage/files.js';
import { Jobs, live, now, safeSession, type Status } from '../../packages/storage/jobs.js';
import { contact } from '../../packages/transport/ipc.js';

type Args = Record<string, any>;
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

function message(value: unknown) {
  check(
    typeof value === 'string' && value.trim() && Array.from(value).length <= 48000,
    'Empty or oversized message',
  );
  return value;
}

export class Workstation {
  readonly files: Files;
  readonly jobs: Jobs;
  readonly project: string;
  readonly commandsPath: string;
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
    const path = join(this.state, 'agent-defaults.json');
    const prefs = existsSync(path) ? load(path) : {};
    check(prefs && typeof prefs === 'object' && !Array.isArray(prefs), 'Invalid agent-defaults.json');
    return Object.fromEntries(
      Object.entries(this.catalog).map(([name, info]) => {
        const pref = prefs[name] ?? {};
        check(typeof pref === 'object' && !Array.isArray(pref), 'Invalid defaults for ' + name);
        return [
          name,
          {
            ...info,
            default_model: pref.model ?? '',
            default_effort: pref.effort ?? '',
            ...(name === 'agy' ? { full_access: pref.full_access === true } : {}),
          },
        ];
      }),
    );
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

  private start(owner: string, kind: Status['kind'], args: Args) {
    const active = this.jobs.active();
    check(active.length < 12, '12 local jobs already running');
    const jid = id();
    const status: Status = {
      id: jid,
      title: '',
      kind,
      owner,
      device: this.name,
      started: now(),
      version: id(),
      state: 'queued',
      pid: null,
    };
    const spec: Args = { cwd: this.project };
    if (kind === 'terminal') {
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
      let session = null,
        input = message(args.prompt);
      if (prev) {
        check(
          prev.kind === 'agent' && prev.agent === agent && prev.state === 'done',
          'Invalid parent run',
        );
        check(
          !active.some((r) => r.session_root === prev.session_root),
          'This session is already running. Use agent_steer.',
        );
        if (safeSession(prev.session) && agent !== 'ollama') session = prev.session;
        else {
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
      const [model, effort] = resolve(agent, entry, args, prev);
      const { prompt, images, files } = this.attachments(input, args.files);
      const options: Args = {
        agent,
        model,
        effort,
        streaming: !!entry.streaming,
        supports_steer: !!entry.supports_steer,
      };
      if (agent === 'claude' && options.supports_steer)
        Object.assign(options, {
          transport: 'stream-json',
          steer_priorities: entry.steer_priorities ?? ['next'],
        });
      if (agent === 'agy') {
        spec.full_access = entry.full_access;
        options.transport = 'acp';
      }
      if (agent === 'ollama' && effort) spec.think = entry.think_values[model][effort];
      if (agent === 'opencode') spec.variant_mode = entry.variant_mode ?? 'suffix';
      Object.assign(spec, options, { prompt, session, images, executable: entry.executable });
      Object.assign(status, options, {
        title: args.prompt.trim().slice(0, 70),
        parent,
        session_root: prev?.session_root ?? jid,
        files,
        can_steer: false,
        turn_id: null,
        steer_count: 0,
      });
    }
    this.jobs.create(status, spec);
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
      summary: args.message.trim().slice(0, 150),
      priority,
    };
    const socket = this.jobs.socket(st.id);
    check(socket, 'Runner offline.');
    return contact(socket, { op: 'steer', request });
  }

  private async read(args: Args) {
    const { id, offset = 0, wait_ms = 0, version } = args;
    const page = this.jobs.read(id, offset);
    if (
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

  async route(actor: string, action: string, args: Args) {
    if (action === 'agent.get' || action === 'agent.stop')
      check(this.jobs.status(args.id).kind === 'agent', 'Not an agent job');
    switch (action) {
      case 'catalog': {
        if (args.refresh) this.catalog = await discover();
        const agents = this.agents();
        for (const info of Object.values(agents)) {
          delete info.executable;
          delete info.think_values;
        }
        return {
          device: this.name,
          project: this.project,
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
      case 'agent.start':
        return this.start(actor, 'agent', args);
      case 'terminal.start':
        return this.start(actor, 'terminal', args);
      case 'agent.steer':
        return this.steer(args);
      case 'job.list':
      case 'agent.list':
        return this.jobs.list(action === 'agent.list');
      case 'job.read':
      case 'agent.get':
        return this.read(args);
      case 'job.stop':
      case 'agent.stop': {
        const st = this.jobs.status(args.id);
        check(live(st.state), 'Job already ended');
        this.jobs.requestStop(st.id);
        const socket = this.jobs.socket(st.id);
        if (socket) await contact(socket, { op: 'stop' });
        return { id: st.id, requested: true };
      }
      default:
        throw Error('Unsupported tool');
    }
  }
}
