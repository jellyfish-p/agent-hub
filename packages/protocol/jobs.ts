import type { Receipt } from './remote.js';

export type JobState = 'queued' | 'running' | 'stopping' | 'stopped' | 'done' | 'failed' | 'interrupted';
export function active(state: JobState) {
  return state === 'queued' || state === 'running' || state === 'stopping';
}
export type TaskKind = 'agent' | 'terminal';
export type Device = { name: string; online: boolean; os: string; alias: string };
export const speeds = ['standard', 'fast', 'ultrafast'] as const;
export type Speed = (typeof speeds)[number];
export type Agent = {
  strict_remote?: boolean;
  models: string[];
  permission_modes?: string[];
  permission_prompt?: boolean;
  model_names?: Record<string, string>;
  efforts?: string[];
  model_efforts?: Record<string, string[]>;
  model_speeds?: Record<string, Speed[]>;
  supports_steer?: boolean;
  supports_swarm?: boolean;
  streaming?: boolean;
  source?: string;
};

// An older CLI or device policy can leave only elevated modes in the menu.
// Never opt the user into those just because they appear first.
export function initialPermission(modes: string[]) {
  return ['ask', 'default', 'read-only', 'deny', 'dontAsk', 'sandbox', 'plan'].find((mode) =>
    modes.includes(mode),
  );
}

export function isModelId(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    value.toLowerCase() !== 'default' &&
    !value.startsWith('-') &&
    /^[\p{L}\p{N}._:/@[\]-]{1,160}$/u.test(value)
  );
}

type ModelOptions = Pick<Agent, 'efforts' | 'model_efforts'>;

// A model-specific empty list means the model has no adjustable levels.
// Apply the same restrictions to IDs typed manually and those in the catalog.
export function effortLevels(agent: string, entry: ModelOptions, model: string): string[] {
  const variants = entry.model_efforts;
  const choices = variants && Object.hasOwn(variants, model) ? variants[model] : (entry.efforts ?? []);
  if (agent === 'claude') {
    if (/(opus|sonnet)-4[-.]6\b/.test(model)) return choices.filter((x) => x !== 'xhigh');
    if (/^(?:haiku)$|haiku-4|(?:opus|sonnet)-4(?:$|[-.](?:[012345]|20\d{6})\b)|claude-3/.test(model))
      return [];
  }
  return choices;
}

export function speedLevels(entry: Pick<Agent, 'model_speeds'>, model: string): Speed[] {
  const choices = entry.model_speeds;
  return choices && Object.hasOwn(choices, model) ? choices[model] : [];
}

// Antigravity also advertises full IDs such as "model-high".
export function agyVariant(id: string, variants: Agent['model_efforts']) {
  const at = id.lastIndexOf('-');
  if (at < 1 || !variants) return;
  const model = id.slice(0, at);
  const effort = id.slice(at + 1);
  if (Object.hasOwn(variants, model) && variants[model].includes(effort)) return { model, effort };
}

export const nativeSources = ['codex', 'agy', 'claude', 'gemini', 'opencode'] as const;
export type NativeSource = (typeof nativeSources)[number];
export type HistorySource = 'hub' | NativeSource;
export type WorkspaceInfo = { path: string; name: string; last_used?: number };
export type WorkspaceList = {
  workspaces: WorkspaceInfo[];
  errors?: Partial<Record<NativeSource, string>>;
};
export type Conversation = {
  source: HistorySource;
  id: string;
  agent: string;
  title: string;
  workspace: string;
  updated: number;
  model?: string;
  effort?: string;
  turns?: number;
  // For Hub conversations this is the latest job in the thread.
  job?: Job;
};
export type ConversationList = { items: Conversation[]; cursor?: string };
export type HistoryMessage = {
  role: 'user' | 'assistant';
  text: string;
  job_id?: string;
  started?: number;
};
export type ConversationPage = {
  messages: HistoryMessage[];
  cursor?: string;
  truncated?: boolean;
  model?: string;
  effort?: string;
};

export type ReviewService = { model: string; provider: string; fingerprint: string };
export type ControlCapabilities = {
  enabled: boolean;
  strict_remote: boolean;
  allow_yolo: boolean;
  system_user: string;
  workspace_roots: string[];
  workspace_exec: boolean;
  review_v1?: ReviewService;
};
export type Binding = {
  binding_id: string;
  orchestrator: string;
  target: string;
  workspace: string;
  system_user: string;
  control_mode: 'read-only' | 'workspace' | 'full' | 'yolo';
  reviewer: 'none' | 'user' | 'server';
  allow_native_dev?: boolean;
  workspace_exec?: boolean;
  fingerprint?: string;
  goal: string;
  expires_at: number;
};
export type ToolActivity = {
  tool_use_id: string;
  tool: string;
  state: 'running' | 'done' | 'failed' | 'unknown';
  at: number;
};
export type Catalog = {
  control_v1?: ControlCapabilities;
  binding?: Binding;
  workspace_history?: boolean;
  project: string;
  commands: string[];
  agents: Record<string, Agent>;
};

// Context is a current gauge. Token counts are cumulative for this task only.
export type TokenUsage = {
  context_used?: number;
  context_limit?: number;
  input_tokens?: number;
  output_tokens?: number;
  cached_tokens?: number;
  reasoning_tokens?: number;
  total_tokens?: number;
};
export type QuotaWindow = {
  label: string;
  used_percent?: number;
  remaining?: number;
  limit?: number;
  reset_at?: number;
  unit?: string;
};
export type HarnessQuota = { windows: QuotaWindow[]; updated_at?: number; stale?: boolean };
export type UsageDay = { day: string; tasks: number; measured: number; total_tokens?: number };
export type UsageSummary = { days: UsageDay[]; recent: Job[] };
export type UsagePeriod = { day: string; start: number; end: number };

// Use the browser's calendar for every device, including 23/25-hour days.
export function usagePeriods(today = new Date()): UsagePeriod[] {
  const midnight = (delta: number) =>
    new Date(today.getFullYear(), today.getMonth(), today.getDate() + delta);
  return Array.from({ length: 7 }, (_, i) => {
    const start = midnight(i - 6);
    const day = [start.getFullYear(), start.getMonth() + 1, start.getDate()]
      .map((part) => String(part).padStart(2, '0'))
      .join('-');
    return { day, start: start.getTime() / 1000, end: midnight(i - 5).getTime() / 1000 };
  });
}

export type Job = {
  binding_id?: string;
  remote_target?: Binding;
  parent_orchestrator?: { device: string; job_id: string };
  reviewing?: boolean;
  review?: boolean;
  activity?: ToolActivity[];
  run_limit_exceeded?: boolean;
  workspace?: string;
  native_session?: string;
  usage?: TokenUsage;
  kind: TaskKind;
  id: string;
  title: string;
  state: JobState;
  pid: number | null;
  interactive?: boolean;
  idle_timeout?: boolean;
  log_start?: number;
  log_segment?: number;
  agent?: string;
  permission?: string;
  approval_id?: string;
  model?: string;
  effort?: string;
  speed?: Speed;
  swarm?: boolean;
  streaming?: boolean;
  supports_steer?: boolean;
  can_steer?: boolean;
  turn_id?: string | null;
  steer_count?: number;
  steer_priorities?: string[];
  last_steer_delivery?: string;
  last_steer_priority?: string;
  last_steer?: string;
  error?: string;
  version: string;
  device: string;
  owner: string;
  started: number;
  ended?: number;
  supervisor?: number;
  parent?: string | null;
  session_root?: string;
  session?: string;
  exit_code?: number | null;
  transport?: string;
  active_model?: string;
  active_effort?: string;
  last_steer_id?: string;
  files?: Receipt[];
};
export type JobPage = {
  status: Job;
  truncated?: boolean;
  offset: number;
  more: boolean;
  output: string;
  result: string | null;
};

export type FileApproval = {
  id: string;
  binding_id: string;
  action: string;
  action_digest: string;
  expires_at: number;
};
export type FleetStatus = { project: string; jobs: Job[]; file_approvals?: FileApproval[] };

/** Resolve only at the controller. Routing and encryption always use the immutable name. */
export function resolveDevice(devices: Device[], input: string): Device {
  const name = input.trim();
  const exact = devices.find((device) => device.name === name);
  if (exact) return exact;
  const matches = devices.filter(
    (device) => device.alias && device.alias.toLowerCase() === name.toLowerCase(),
  );
  if (!matches.length) throw Error(`Unknown device / 未找到设备「${name}」`);
  if (matches.length > 1)
    throw Error(
      `Ambiguous device / 设备重名「${name}」，请使用 ID：${matches.map((d) => d.name).join(', ')}`,
    );
  return matches[0];
}

function firstAgent(catalog?: Catalog) {
  const agents = catalog?.agents ?? {};
  const names = Object.keys(agents);
  return names.find((key) => agents[key].models.some(isModelId)) ?? names[0] ?? '';
}

export type Selection = {
  agent: string;
  model: string;
  effort: string;
  speed?: Speed;
  swarm?: boolean;
  permission?: string;
  fromCatalog?: boolean;
};

export function preferredEffort(levels: string[]) {
  return (
    ['high', 'medium', 'low', 'on'].find((level) => levels.includes(level)) ??
    levels.find((level) => !['none', 'off', 'persistent'].includes(level)) ??
    levels[0] ??
    ''
  );
}

export function selectionFor(
  catalog?: Catalog,
  agent = firstAgent(catalog),
  selected?: Pick<Job, 'model' | 'effort' | 'speed' | 'swarm' | 'permission'>,
): Selection {
  const entry = catalog && Object.hasOwn(catalog.agents, agent) ? catalog.agents[agent] : undefined;
  const id = selected?.model || entry?.models.find(isModelId) || '';
  const variant = agent === 'agy' ? agyVariant(id, entry?.model_efforts) : undefined;
  const model = variant?.model ?? id;
  const effort = variant?.effort ?? selected?.effort ?? '';
  const modes = entry?.permission_modes ?? [];
  const permission =
    selected?.permission && modes.includes(selected.permission)
      ? selected.permission
      : initialPermission(modes);
  if (!entry || !isModelId(model)) return { agent, model, effort, permission };
  const levels = effortLevels(agent, entry, model);
  const available = speedLevels(entry, model);
  return {
    agent,
    model,
    permission,
    effort: levels.includes(effort) ? effort : preferredEffort(levels),
    ...(agent === 'agy' && entry.supports_swarm && { swarm: selected?.swarm === true }),
    ...(available.length && {
      speed: selected?.speed && available.includes(selected.speed) ? selected.speed : 'standard',
    }),
    fromCatalog: entry.models.includes(model),
  };
}

// Defaults are for missing fields only. Never replace an explicit unsupported choice.
export function quickSelection(
  catalog: Catalog,
  options: Pick<Partial<Selection>, 'agent' | 'model' | 'effort' | 'speed' | 'swarm'> = {},
): Selection {
  const { model, effort, speed, swarm } = options;
  if (model != null && !isModelId(model)) throw Error('Invalid model ID');
  const agent =
    options.agent ??
    (model
      ? Object.keys(catalog.agents).find((name) => {
          // Another harness may list the same Gemini model before agy.
          if (swarm && name !== 'agy') return false;
          const entry = catalog.agents[name];
          return (
            entry.models.includes(model) || (name === 'agy' && !!agyVariant(model, entry.model_efforts))
          );
        })
      : swarm
        ? 'agy'
        : firstAgent(catalog));
  if (!agent || !Object.hasOwn(catalog.agents, agent)) {
    if (!options.agent && model)
      throw Error('Model not found in catalog. Specify an agent for a custom model ID');
    throw Error('Agent not installed: ' + (agent || 'no available agent'));
  }
  const selected = selectionFor(catalog, agent, { model, effort, speed, swarm });
  if (!isModelId(selected.model)) throw Error('No available model for ' + agent);
  if (agent === 'ollama' && !selected.fromCatalog) throw Error('Choose an installed Ollama model');
  if (effort != null && effort !== selected.effort)
    throw Error(`Unsupported effort '${effort}' for ${agent}/${selected.model}`);
  if (speed != null && speed !== selected.speed)
    throw Error(`Unsupported speed '${speed}' for ${agent}/${selected.model}`);
  if (swarm && !selected.swarm) throw Error('Swarm requires a supported agy installation');
  return selected;
}
