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
export function settingsText(job: Job) {
  const model = job.model || '客户端默认';
  const effort = job.effort || (job.effort === undefined ? '未记录' : '客户端默认');
  return '模型 ' + model + ' · 思考强度 ' + effort;
}
export function message(error: unknown) {
  return error instanceof Error ? error.message : String(error);
}
