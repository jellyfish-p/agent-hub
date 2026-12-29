import type { Binding, Device, FileApproval, FleetStatus } from '../../packages/protocol/jobs.js';
import type { Remote } from '../../packages/protocol/remote.js';
import {
  canApproveMaterial,
  loadApprovalMaterial,
  verifyBindingWithCatalog,
  type BindingVerification,
  type LoadedApproval,
} from './control';
import { isRevocationConfirmed, isRevocationPending } from './revocations';

export type { FileApproval };

export type PendingFileApproval = {
  device: Device;
  target: string;
  approval: FileApproval;
};

export type ActiveFileApproval = {
  target: string;
  approval: FileApproval;
};

export function fileApprovalActionLabel(action: string) {
  switch (action) {
    case 'remote.write':
      return '写入文件';
    case 'remote.edit':
      return '编辑文件';
    case 'remote.delete':
      return '删除文件';
    case 'remote.move':
      return '移动 / 重命名';
    case 'job.input':
      return '发送进程输入';
    default:
      return action;
  }
}

export function isFileApprovalActive(
  approval: Partial<FileApproval> | null | undefined,
  nowMs = Date.now(),
): approval is FileApproval {
  if (!approval) return false;
  if (
    typeof approval.id !== 'string' ||
    !approval.id ||
    typeof approval.binding_id !== 'string' ||
    !approval.binding_id ||
    typeof approval.action !== 'string' ||
    !approval.action ||
    typeof approval.action_digest !== 'string' ||
    !approval.action_digest
  ) {
    return false;
  }
  return Number.isFinite(approval.expires_at) && approval.expires_at! * 1000 > nowMs;
}

export function fileApprovalsForDevice(
  device: Pick<Device, 'name' | 'online'>,
  status: FleetStatus | undefined,
  nowMs = Date.now(),
): FileApproval[] {
  if (!device.online || !status?.file_approvals?.length) return [];
  const seen = new Set<string>();
  const items: FileApproval[] = [];
  for (const item of status.file_approvals) {
    if (!isFileApprovalActive(item, nowMs) || seen.has(item.id)) continue;
    seen.add(item.id);
    items.push(item);
  }
  items.sort((a, b) => a.expires_at - b.expires_at || a.id.localeCompare(b.id));
  return items;
}

export function collectPendingFileApprovals(
  devices: Device[],
  getStatus: (name: string) => FleetStatus | undefined,
  nowMs = Date.now(),
): PendingFileApproval[] {
  const seen = new Set<string>();
  const list: PendingFileApproval[] = [];
  for (const device of devices) {
    if (!device.online) continue;
    for (const approval of fileApprovalsForDevice(device, getStatus(device.name), nowMs)) {
      const key = `${device.name}:${approval.id}`;
      if (seen.has(key)) continue;
      seen.add(key);
      list.push({ device, target: device.name, approval });
    }
  }
  list.sort(
    (a, b) =>
      a.approval.expires_at - b.approval.expires_at ||
      a.target.localeCompare(b.target) ||
      a.approval.id.localeCompare(b.approval.id),
  );
  return list;
}

export function fileApprovalToastId(target: string, approvalId: string) {
  return `${target}/file/${approvalId}`;
}

export async function verifyFileApprovalBinding(
  remote: Pick<Remote, 'peer'>,
  target: string,
  bindingId: string,
  nowMs = Date.now(),
): Promise<BindingVerification> {
  const result = await verifyBindingWithCatalog(
    remote,
    { target, binding_id: bindingId } as Binding,
    nowMs,
  );
  if (result.status === 'valid' && result.binding?.target !== target) {
    return {
      status: 'invalid',
      binding: result.binding,
      reason: '目标设备与绑定记录不一致，已禁用批准',
    };
  }
  return result;
}

export async function loadVerifiedFileApproval(
  remote: Pick<Remote, 'peer'>,
  target: string,
  approval: FileApproval,
  nowMs = Date.now(),
): Promise<{ verification: BindingVerification; loaded: LoadedApproval }> {
  const [verification, loaded] = await Promise.all([
    verifyFileApprovalBinding(remote, target, approval.binding_id, nowMs),
    loadApprovalMaterial(
      remote,
      target,
      { id: approval.id, action: approval.action, action_digest: approval.action_digest },
      undefined,
      approval.binding_id,
    ),
  ]);
  return { verification, loaded };
}

export function isVerifiedFileBinding(
  approval: Pick<FileApproval, 'binding_id'>,
  verification: BindingVerification | undefined,
  target: string,
) {
  return (
    verification?.status === 'valid' &&
    verification.binding?.binding_id === approval.binding_id &&
    verification.binding?.target === target
  );
}

export function fileApprovalRevocationReason(target: string, bindingId: string): string {
  if (!target || !bindingId) return '';
  if (isRevocationPending(target, bindingId)) {
    return '该绑定撤销尚未确认，已禁用批准；仍可查看审批材料或拒绝。';
  }
  if (isRevocationConfirmed(target, bindingId)) {
    return '该绑定已解除，已禁用批准；仍可查看审批材料或拒绝。';
  }
  return '';
}

export function canAllowFileApproval(
  approval: FileApproval,
  verification: BindingVerification | undefined,
  loaded: LoadedApproval | undefined,
  target: string,
  targetOnline: boolean,
  nowMs = Date.now(),
) {
  if (fileApprovalRevocationReason(target, approval.binding_id)) {
    return false;
  }
  const bindingValid = isVerifiedFileBinding(approval, verification, target);
  return canApproveMaterial(
    { ...approval, state: 'pending' },
    loaded,
    bindingValid,
    targetOnline,
    nowMs,
  );
}

export async function decideFileApproval(params: {
  remote: Pick<Remote, 'mutate'>;
  target: string;
  approval: FileApproval;
  verification?: BindingVerification;
  loaded?: LoadedApproval;
  targetOnline: boolean;
  allow: boolean;
  nowMs?: number;
}) {
  const {
    remote,
    target,
    approval,
    verification,
    loaded,
    targetOnline,
    allow,
    nowMs = Date.now(),
  } = params;
  if (!targetOnline) throw Error('目标设备离线');
  if (allow) {
    const revokeReason = fileApprovalRevocationReason(target, approval.binding_id);
    if (revokeReason) throw Error(revokeReason);
    if (!canAllowFileApproval(approval, verification, loaded, target, targetOnline, nowMs)) {
      throw Error('审批材料或绑定未核验通过，已禁用批准');
    }
  }
  const digest = loaded?.action_digest || approval.action_digest;
  if (!digest) throw Error('缺少审批摘要，无法提交决定');
  await remote.mutate(target, 'approval.decide', {
    id: approval.id,
    action_digest: digest,
    allow,
  });
}
