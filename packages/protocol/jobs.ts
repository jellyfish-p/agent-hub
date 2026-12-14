import type { Receipt } from './remote.js';

export type JobState = 'queued' | 'running' | 'stopping' | 'stopped' | 'done' | 'failed' | 'interrupted';
export function active(state: JobState) {
  return state === 'queued' || state === 'running' || state === 'stopping';
}
export type TaskKind = 'agent' | 'terminal';
export type Device = { name: string; online: boolean; os: string; alias: string };
export type Agent = {
  models: string[];
  permission_modes?: string[];
  permission_prompt?: boolean;
  model_names?: Record<string, string>;
  efforts?: string[];
  model_efforts?: Record<string, string[]>;
  supports_steer?: boolean;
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

// Antigravity also advertises full IDs such as "model-high".
export function agyVariant(id: string, variants: Agent['model_efforts']) {
  const at = id.lastIndexOf('-');
  if (at < 1 || !variants) return;
  const model = id.slice(0, at);
  const effort = id.slice(at + 1);
  if (Object.hasOwn(variants, model) && variants[model].includes(effort)) return { model, effort };
}

export type Catalog = {
  project: string;
  commands: string[];
  agents: Record<string, Agent>;
};

export type Job = {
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
