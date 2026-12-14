import type { Remote, Receipt } from '../../packages/protocol/remote.js';

import { active, type TaskKind, type Job, type JobState } from '../../packages/protocol/jobs.js';
export type { Agent, Catalog, Device, Job, JobPage, TaskKind } from '../../packages/protocol/jobs.js';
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
export function settingsText(job: Job, compact = false) {
  const values = [
    job.model && (compact ? job.model : '模型 ' + job.model),
    job.effort && (compact ? job.effort : '思考强度 ' + job.effort),
  ];
  return values.filter(Boolean).join(' · ') || '模型未记录';
}
export function message(error: unknown) {
  return error instanceof Error ? error.message : String(error);
}
