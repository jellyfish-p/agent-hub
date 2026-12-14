import type { Receipt } from './remote.js';

export type JobState = 'queued' | 'running' | 'stopping' | 'stopped' | 'done' | 'failed' | 'interrupted';
export function active(state: JobState) {
  return state === 'queued' || state === 'running' || state === 'stopping';
}
export type TaskKind = 'agent' | 'terminal';
export type Device = { name: string; online: boolean };
export type Agent = {
  models: string[];
  efforts?: string[];
  model_efforts?: Record<string, string[]>;
  model_defaults?: Record<string, string>;
  default_model?: string;
  default_effort?: string;
  supports_steer?: boolean;
  streaming?: boolean;
  source?: string;
};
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
  agent?: string;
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
  offset: number;
  more: boolean;
  output: string;
  result: string | null;
};
