import { lstatSync } from 'node:fs';
import { resolve } from 'node:path';
import type { Fields } from './runtime.js';

export type NativeReview = {
  turn_id: string;
  detail: Fields;
  manual: boolean;
};

function nonempty(value: unknown): value is string {
  return typeof value === 'string' && !!value.trim();
}

// Native patches are applied by Codex itself. Reject a grant if the file was
// edited, substituted or created while we waited for a decision.
function version(file: string) {
  const stat = lstatSync(file, { bigint: true, throwIfNoEntry: false });
  if (!stat) return null;
  if (!stat.isFile()) throw Error('Cannot verify native patch target');
  return [stat.dev, stat.ino, stat.size, stat.ctimeNs, stat.mtimeNs].join(':');
}

// Unlike the legacy preview, a bound request includes the whole operation.
// Do not include model reasoning, unrequested session-wide rules, or stdout.
export function codexReview(
  method: string,
  params: Fields,
  item: Fields | undefined,
  workspace: string,
) {
  const { turnId, itemId, environmentId } = params;
  if (!nonempty(turnId) || !nonempty(itemId)) return;
  const detail: Fields = { method, ...(environmentId != null && { environmentId }) };
  const paths = new Map<string, string | null>();
  if (method === 'item/permissions/requestApproval') {
    const { permissions } = params;
    if (
      !permissions ||
      typeof permissions !== 'object' ||
      Array.isArray(permissions) ||
      !Object.values(permissions).some(Boolean) ||
      Object.keys(permissions).some((key) => !['network', 'fileSystem'].includes(key))
    )
      return;
    Object.assign(detail, { permissions, scope: 'turn', cwd: params.cwd ?? workspace });
  } else if (method === 'item/fileChange/requestApproval') {
    // grantRoot extends beyond this patch. Never grant a session-wide rule.
    if (
      params.grantRoot != null ||
      item?.type !== 'fileChange' ||
      !Array.isArray(item.changes) ||
      !item.changes.length
    )
      return;
    const changes: Fields[] = [];
    for (const change of item.changes) {
      if (
        !nonempty(change?.path) ||
        !nonempty(change.diff) ||
        !['add', 'update', 'delete'].includes(change.kind?.type)
      )
        return;
      const { path, kind, diff } = change;
      const target = resolve(workspace, path);
      const move = kind.move_path;
      if (move != null && !nonempty(move)) return;
      paths.set(target, version(target));
      if (move) {
        const destination = resolve(workspace, move);
        paths.set(destination, version(destination));
      }
      changes.push({ path, kind, diff });
    }
    Object.assign(detail, {
      changes,
      versions: [...paths].map(([path, version]) => ({ path, version })),
    });
  } else if (method === 'item/commandExecution/requestApproval') {
    const { kind = 'command', networkApprovalContext: net, additionalPermissions } = params;
    if (!['command', 'writeStdin', 'humanCommand'].includes(kind)) return;
    if (net) {
      if (!nonempty(net.host) || !nonempty(net.protocol)) return;
      detail.networkApprovalContext = { host: net.host, protocol: net.protocol };
    }
    // A subcommand or stdin callback refers to a distinct action. Never
    // substitute the original parent command when that action is missing.
    const direct = kind !== 'command' || params.approvalId != null;
    const command = params.command ?? (direct ? undefined : item?.command);
    const cwd = params.cwd ?? item?.cwd;
    if (!net || command != null || kind !== 'command') {
      if (!nonempty(command) || !nonempty(cwd)) return;
      Object.assign(detail, { command, cwd });
    }
    Object.assign(detail, { kind, additionalPermissions });
  } else return;
  const request: NativeReview = {
    turn_id: turnId,
    detail,
    manual: method === 'item/permissions/requestApproval' || detail.kind === 'humanCommand',
  };
  return { request, unchanged: () => [...paths].every(([path, value]) => version(path) === value) };
}
