import type { Remote, Receipt } from '../../packages/protocol/remote.js';

import {
  active,
  nativeSources,
  type TaskKind,
  type Job,
  type JobState,
  type Selection,
  type Speed,
} from '../../packages/protocol/jobs.js';
export { nativeSources };
export type {
  Agent,
  Binding,
  Catalog,
  ControlCapabilities,
  Conversation,
  ConversationList,
  ConversationPage,
  Device,
  HistoryMessage,
  HistorySource,
  Job,
  JobPage,
  NativeSource,
  ReviewService,
  TaskKind,
  ToolActivity,
  WorkspaceInfo,
  WorkspaceList,
} from '../../packages/protocol/jobs.js';
export type Attachment = File | Receipt;
export type Tab = TaskKind | 'files';
export const labels = {
  queued: '排队中',
  running: '运行中',
  stopping: '停止中',
  stopped: '已停止',
  done: '完成',
  failed: '失败',
  interrupted: '已中断',
} satisfies Record<JobState, string>;
export type Session = {
  remote: Remote;
  target: string;
  available: boolean;
  toast: (message: string) => void;
};
export function live(job: Job) {
  return active(job.state);
}
export const speedNames: Record<Speed, string> = {
  standard: '标准',
  fast: 'Fast',
  ultrafast: 'Ultrafast',
};

export function samePreset(current: Selection | undefined, preset: Selection) {
  return (
    current?.agent === preset.agent &&
    current.model === preset.model &&
    current.effort === preset.effort &&
    (current.speed ?? 'standard') === (preset.speed ?? 'standard') &&
    Boolean(current.swarm) === Boolean(preset.swarm)
  );
}

export function settingsText(
  job: Pick<Job, 'agent' | 'model' | 'effort' | 'speed' | 'swarm'>,
  compact = false,
) {
  const values = [
    job.model && (compact ? job.model : '模型 ' + job.model),
    job.effort && (compact ? job.effort : '思考强度 ' + job.effort),
    job.speed &&
      (!compact || job.speed !== 'standard') &&
      (compact ? '' : '速度 ') + speedNames[job.speed],
    job.agent === 'agy' && job.swarm && 'Swarm',
  ];
  return values.filter(Boolean).join(' · ') || '模型未记录';
}
export function message(error: unknown) {
  return error instanceof Error ? error.message : String(error);
}
