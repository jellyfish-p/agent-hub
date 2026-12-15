import { quickSelection, type Selection } from '../../packages/protocol/jobs.js';
import type { Receipt, Remote } from '../../packages/protocol/remote.js';
import type { Attachment, Catalog, Device, Job } from './types';

export type TransferFile = Receipt | { name: string; id?: never };
export type DispatchRequest = {
  target: string;
  prompt?: string;
  command?: string;
  selection?: Selection;
  attachments?: Attachment[];
  outbox?: string[];
  current?: () => boolean;
};

export async function forwardFile(remote: Remote, source: string, target: string, file: TransferFile) {
  const { name, data } = file.id
    ? await remote.fetchTemp(source, file.id)
    : { name: file.name, data: await remote.fetch(source, file.name) };
  if (name !== file.name) throw Error('源文件已变更，请刷新后重试');
  return remote.send(target, name, data);
}

// A direct dispatch never has a parent, including when the composer on the
// source device is currently steering or resuming a high-permission job.
export async function dispatchJob(
  remote: Remote,
  source: string,
  device: Device,
  catalog: Catalog,
  { target, command, prompt, selection, attachments = [], outbox = [], current }: DispatchRequest,
) {
  function checkTarget() {
    if (target !== device.name || !device.online) throw Error('目标设备离线');
    if (current && !current()) throw Error('任务已切换，本次输入未发送');
  }
  checkTarget();
  if (command !== undefined) {
    if (!catalog.commands.includes(command)) throw Error('请选择目标设备已登记的命令');
    if (attachments.length || outbox.length || prompt?.trim()) throw Error('后台命令不接受额外内容');
    return remote.peer<Job>(target, 'terminal.start', { command });
  }
  if (!prompt?.trim() || Array.from(prompt).length > 48_000)
    throw Error('请填写任务内容，最多 48000 字');
  if (attachments.length + outbox.length > 8) throw Error('每次最多 8 个附件');
  const { agent, model, effort, speed, swarm, permission: initial } = quickSelection(catalog, selection);
  const modes = catalog.agents[agent].permission_modes ?? [];
  const permission = selection?.permission ?? initial;
  if ((modes.length || agent === 'codex' || permission) && (!permission || !modes.includes(permission)))
    throw Error('请明确选择目标设备支持的权限模式');
  const ids: string[] = [];
  for (const file of attachments) {
    checkTarget();
    let receipt: Receipt;
    if ('id' in file) {
      receipt = source === target ? file : await forwardFile(remote, source, target, file);
    } else {
      receipt = await remote.send(target, file.name, new Uint8Array(await file.arrayBuffer()));
    }
    ids.push(receipt.id);
  }
  for (const name of outbox) {
    checkTarget();
    ids.push((await forwardFile(remote, source, target, { name })).id);
  }
  checkTarget();
  return remote.peer<Job>(target, 'agent.start', {
    agent,
    model,
    effort,
    speed,
    swarm,
    permission,
    prompt,
    files: ids,
  });
}
