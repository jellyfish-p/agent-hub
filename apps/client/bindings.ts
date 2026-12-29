import { realpathSync, statSync } from 'node:fs';
import { homedir, userInfo } from 'node:os';
import { join, resolve, sep } from 'node:path';
import { id } from '../../packages/protocol/index.js';
import type { Binding, ControlCapabilities, Job } from '../../packages/protocol/jobs.js';
import { check, load, sha, validId } from '../../packages/storage/common.js';
import { now } from '../../packages/storage/jobs.js';
import { Operations, type Fields } from '../../packages/storage/operations.js';
import type { Profile } from '../../packages/transport/profile.js';
import { Reviews } from './review.js';

export function permitsCommand(binding: Binding) {
  return (
    binding.control_mode === 'full' ||
    binding.control_mode === 'yolo' ||
    (binding.control_mode === 'workspace' && binding.workspace_exec === true)
  );
}

export function boundPermission(binding: Binding, review: boolean, previous?: string) {
  if (review || previous === 'read-only' || binding.control_mode === 'read-only') return 'read-only';
  if (binding.control_mode === 'yolo') return 'full';
  return binding.allow_native_dev === true ? 'ask' : 'read-only';
}

export function permitsBoundAgent(binding: Binding, job: Job) {
  return (
    job.agent === 'codex' &&
    job.permission === boundPermission(binding, job.review === true, job.permission)
  );
}

function rootPath(raw: unknown) {
  check(
    typeof raw === 'string' &&
      raw.trim() &&
      (raw === '~' || raw.startsWith('~/') || raw.startsWith('/')),
    'Invalid root',
  );
  const path = realpathSync(
    raw === '~' ? homedir() : raw.startsWith('~/') ? resolve(homedir(), raw.slice(2)) : raw,
  );
  check(statSync(path).isDirectory(), 'Workspace unavailable');
  return path;
}

export class Bindings {
  readonly operations: Operations;
  readonly reviews = new Reviews();
  private relay: string;
  constructor(
    state: string,
    private project: string,
    private cfg: Profile,
    private config = join(homedir(), '.agent-hub', 'v2', 'control.json'),
  ) {
    this.relay = sha(JSON.stringify([cfg.url, cfg.name, cfg.password]));
    this.operations = new Operations(state, this.relay);
    this.operations.db.exec(`CREATE TABLE IF NOT EXISTS bindings (
      id TEXT PRIMARY KEY,relay TEXT,peer TEXT,body TEXT,active INTEGER DEFAULT 1)`);
  }
  capabilities(strict_remote = false): ControlCapabilities {
    const caps: ControlCapabilities = {
      enabled: false,
      strict_remote,
      system_user: userInfo().username,
      allow_yolo: false,
      workspace_roots: [],
      workspace_exec: false,
    };
    try {
      const prefs = load(this.config);
      if (
        prefs.remote_control !== true ||
        (prefs.workspace_exec !== undefined && typeof prefs.workspace_exec !== 'boolean') ||
        (prefs.allow_yolo !== undefined && typeof prefs.allow_yolo !== 'boolean')
      )
        return caps;
      const roots = prefs.workspace_roots === undefined ? [this.project] : prefs.workspace_roots;
      check(Array.isArray(roots) && roots.length > 0 && roots.length <= 128, 'Invalid workspace roots');
      return {
        ...caps,
        enabled: true,
        workspace_exec: prefs.workspace_exec === true,
        workspace_roots: roots.map(rootPath),
        allow_yolo: prefs.allow_yolo === true,
        review_v1: this.reviews.service,
      };
    } catch {
      return caps;
    }
  }
  private verify(binding: Binding, caps = this.capabilities()) {
    check(
      caps.enabled && caps.system_user === binding.system_user && binding.target === this.cfg.name,
      'Remote control unavailable',
    );
    check(binding.expires_at > now(), 'Binding expired');
    const cwd = rootPath(binding.workspace);
    check(cwd === binding.workspace, 'Workspace changed');
    if (binding.workspace_exec === true)
      check(caps.workspace_exec === true, 'Workspace execution disabled');
    if (binding.control_mode === 'yolo') check(caps.allow_yolo, 'YOLO disabled');
    else if (binding.control_mode !== 'full')
      check(
        caps.workspace_roots.some(
          (root) => cwd === root || cwd.startsWith(root.endsWith(sep) ? root : root + sep),
        ),
        'Outside allowed workspace roots',
      );
    if (binding.reviewer === 'server')
      check(
        caps.review_v1 && binding.fingerprint === caps.review_v1.fingerprint,
        'Review service changed',
      );
  }
  open(args: Fields, workspace: string): Binding {
    const { control_mode, reviewer, orchestrator, goal } = args;
    check(args.confirmed === true, 'Confirm target and permissions');
    check(
      typeof orchestrator === 'string' &&
        orchestrator !== this.cfg.name &&
        Object.hasOwn(this.cfg.peers, orchestrator),
      'Unpaired orchestrator',
    );
    check(typeof goal === 'string' && goal.trim() && goal.length <= 2048, 'Confirm a short task goal');
    check(
      args.allow_native_dev === undefined || typeof args.allow_native_dev === 'boolean',
      'Invalid native development permission',
    );
    check(
      (['workspace', 'full'].includes(control_mode) && ['user', 'server'].includes(reviewer)) ||
        (['read-only', 'yolo'].includes(control_mode) && reviewer === 'none'),
      'Invalid permissions',
    );
    const caps = this.capabilities();
    const binding: Binding = {
      binding_id: id(),
      target: this.cfg.name,
      orchestrator,
      workspace,
      control_mode,
      ...(control_mode === 'workspace' && { workspace_exec: caps.workspace_exec === true }),
      reviewer,
      ...((control_mode === 'workspace' || control_mode === 'full') && {
        allow_native_dev: args.allow_native_dev === true,
      }),
      system_user: userInfo().username,
      goal,
      expires_at: now() + 7 * 86400,
      ...(reviewer === 'server' && { fingerprint: args.fingerprint }),
    };
    this.verify(binding, caps);
    this.operations.db
      .prepare('INSERT INTO bindings (id,relay,peer,body) VALUES (?,?,?,?)')
      .run(binding.binding_id, this.relay, sha(this.cfg.peers[orchestrator]), JSON.stringify(binding));
    return binding;
  }
  get(key: string, actor?: string): Binding {
    const row = this.operations.db
      .prepare('SELECT body,peer FROM bindings WHERE id=? AND relay=? AND active=1')
      .get(validId(key), this.relay);
    check(row, 'Binding unavailable');
    const binding = JSON.parse(String(row.body)) as Binding;
    // A binding created before native development was optional has no consent record.
    if (binding.control_mode === 'workspace' || binding.control_mode === 'full')
      binding.allow_native_dev = binding.allow_native_dev === true;
    if (actor !== undefined) check(actor === binding.orchestrator, 'Wrong orchestrator');
    try {
      check(
        Object.hasOwn(this.cfg.peers, binding.orchestrator) &&
          row.peer === sha(this.cfg.peers[binding.orchestrator]),
        'Pairing changed',
      );
      this.verify(binding);
    } catch (error) {
      this.revoke(key);
      throw error;
    }
    return binding;
  }
  revoke(key: string) {
    this.operations.db
      .prepare('UPDATE bindings SET active=0 WHERE id=? AND relay=?')
      .run(validId(key), this.relay);
    return { binding_id: key, revoked: true };
  }
  // Revalidate even idle conversations when local settings or the advertised model change.
  recheck() {
    for (const row of this.operations.db
      .prepare('SELECT id FROM bindings WHERE relay=? AND active=1')
      .all(this.relay)) {
      try {
        this.get(String(row.id));
      } catch {
        /* get permanently expires invalid bindings */
      }
    }
  }
}
