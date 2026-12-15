import type { QuotaWindow } from '../protocol/jobs.js';
import { codexReview } from './codexReview.js';
import { codexQuota, CodexUsage } from './codexUsage.js';
import {
  check,
  LIMIT,
  Receipts,
  Rpc,
  runChild,
  type AgentHooks,
  type AgentSpec,
  type Fields,
} from './runtime.js';

function inputs(text: string, images: string[]) {
  return [{ type: 'text', text }, ...images.map((path) => ({ type: 'localImage', path }))];
}

export async function initializeCodex(rpc: Rpc, review = false) {
  await rpc.call('initialize', {
    clientInfo: { name: 'agent_hub', title: 'Agent Hub', version: '2.0' },
    ...(review && { capabilities: { experimentalApi: true, requiredHumanApproval: true } }),
  });
  rpc.send({ method: 'initialized', params: {} });
}

// Thread requests use kebab-case sandbox names. The response reports a
// structured policy with a camel-case type, including on thread/resume.
type Permission = {
  sandbox: string;
  type: string;
  profile: string;
  approvalPolicy: string;
  approvalsReviewer?: string;
};
const workspace = {
  sandbox: 'workspace-write',
  type: 'workspaceWrite',
  profile: ':workspace',
  approvalPolicy: 'on-request',
};
const permissions: Record<string, Permission> = {
  ask: { ...workspace, approvalsReviewer: 'user' },
  auto: { ...workspace, approvalsReviewer: 'auto_review' },
  'read-only': {
    sandbox: 'read-only',
    type: 'readOnly',
    profile: ':read-only',
    approvalPolicy: 'never',
  },
  full: {
    sandbox: 'danger-full-access',
    type: 'dangerFullAccess',
    profile: ':danger-full-access',
    approvalPolicy: 'never',
  },
};

async function list(rpc: Rpc, method: string, params: Fields = {}) {
  const data: Fields[] = [];
  const seen = new Set<string>();
  let cursor: string | undefined;
  do {
    const page = await rpc.call(method, { ...params, limit: 100, cursor });
    check(Array.isArray(page.data), 'Invalid Codex list');
    data.push(...page.data);
    cursor = page.nextCursor;
    if (cursor) {
      check(typeof cursor === 'string' && !seen.has(cursor), 'Invalid Codex cursor');
      seen.add(cursor);
    }
  } while (cursor);
  return data;
}

async function permissionModes(rpc: Rpc, cwd: string) {
  // Older servers may lack one or more of these optional discovery calls.
  const requirements = await rpc
    .call('configRequirements/read', {})
    .then((r) => r.requirements)
    .catch(() => null);
  const profiles = await list(rpc, 'permissionProfile/list', { cwd }).catch(() => []);
  const features = await list(rpc, 'experimentalFeature/list').catch(() => []);
  const auto = features.some((f) => f.name === 'guardian_approval' && f.enabled === true);
  return Object.keys(permissions).filter((name) => {
    const { sandbox, approvalPolicy, profile } = permissions[name];
    return (
      (name !== 'auto' || auto) &&
      (!requirements?.allowedSandboxModes || requirements.allowedSandboxModes.includes(sandbox)) &&
      (!requirements?.allowedApprovalPolicies ||
        requirements.allowedApprovalPolicies.includes(approvalPolicy)) &&
      !profiles.some((p) => p.id === profile && !p.allowed)
    );
  });
}

// Ask the same local app server that runs tasks. Listing models needs no thread or turn.
export function listCodexModels(executable: string, cwd: string) {
  return runChild(
    { agent: 'codex', executable, cwd },
    ['app-server', '--stdio'],
    { signal: AbortSignal.timeout(8000) },
    async (proc) => {
      const rpc = new Rpc(proc, 'Codex', () => {});
      await initializeCodex(rpc);
      const permission_modes = await permissionModes(rpc, cwd);
      const data = await list(rpc, 'model/list', { includeHidden: false }).catch(() => null);
      return { data: data ?? [], permission_modes, ...(!data && { unavailable: true }) };
    },
  );
}

export function readCodexQuota(executable: string, cwd: string): Promise<QuotaWindow[]> {
  return runChild(
    { agent: 'codex', executable, cwd },
    ['app-server', '--stdio'],
    { signal: AbortSignal.timeout(5000) },
    async (proc) => {
      const rpc = new Rpc(proc, 'Codex', () => {});
      await initializeCodex(rpc);
      return codexQuota(await rpc.call('account/rateLimits/read', { excludeResetCreditDetails: true }));
    },
  ).catch(() => []);
}

function approvalPreview(method: string, params: Fields, item?: Fields) {
  const { reason, networkApprovalContext: net } = params;
  const lines: string[] = [];
  let title = '';
  if (method === 'item/commandExecution/requestApproval') {
    if (params.kind && !['command', 'writeStdin', 'humanCommand'].includes(params.kind)) return;
    if (net) {
      if (!net.host || !net.protocol) return;
      title = '允许本次网络访问？';
      lines.push(`${net.protocol}://${net.host}`);
    } else {
      const command = params.command ?? (params.kind === 'writeStdin' ? null : item?.command);
      if (typeof command !== 'string' || !command.trim()) return;
      title = params.kind === 'writeStdin' ? '允许向终端发送输入？' : '允许执行这条命令？';
      lines.push(command);
      const cwd = params.cwd ?? item?.cwd;
      if (cwd) lines.push('目录　' + cwd);
      if (params.additionalPermissions)
        lines.push(JSON.stringify(params.additionalPermissions, null, 2));
    }
  } else if (method === 'item/fileChange/requestApproval') {
    title = '允许本次文件修改？';
    for (const change of item?.changes ?? []) {
      if (!change.path) return;
      const action =
        change.kind?.type === 'delete' ? '删除' : change.kind?.type === 'add' ? '新增' : '修改';
      lines.push(
        action + '　' + change.path + (change.kind?.move_path ? ' → ' + change.kind.move_path : ''),
      );
    }
    if (!lines.length) return;
    if (params.grantRoot) lines.push('申请写入目录　' + params.grantRoot);
  } else if (method === 'item/permissions/requestApproval') {
    title = '允许本轮使用以下权限？';
    const requested = Object.keys(params.permissions ?? {});
    if (!requested.length || requested.some((key) => !['network', 'fileSystem'].includes(key))) return;
    lines.push(JSON.stringify(params.permissions, null, 2));
  }
  if (!title) return;
  if (typeof reason === 'string' && reason) lines.push(reason);
  const detail = lines.join('\n');
  // Never ask someone to grant a permission based on a truncated preview.
  if (detail.length <= 16384) return { title, detail };
}

export function codex(spec: AgentSpec, hooks: AgentHooks) {
  if (spec.binding_id) {
    check(
      spec.permission && ['read-only', 'ask', 'full'].includes(spec.permission),
      'Missing or unsupported bound Codex permission',
    );
    check(!spec.images.length, 'Local attachments unavailable on bound Codex');
  }
  const mode = spec.permission ?? 'full';
  // Omission preserves the CLI's settings. An explicit standard speed clears a
  // previous accelerated tier even when resuming an existing thread.
  const tier = spec.speed && {
    serviceTier: {
      standard: null,
      fast: spec.legacy_fast ? 'fast' : 'priority',
      ultrafast: 'ultrafast',
    }[spec.speed],
  };
  check(Object.hasOwn(permissions, mode), 'Unsupported Codex permission mode');
  const { sandbox, type, approvalPolicy, approvalsReviewer } = permissions[mode];
  return runChild(spec, ['app-server', '--stdio'], hooks, async (proc) => {
    let threadId: string | undefined, turnId: string | undefined;
    let itemId: string | undefined,
      partial = '',
      answer = '',
      size = 0;
    const state: { finished?: Fields } = {};
    const usage = new CodexUsage(!!spec.session);
    const receipts = new Receipts(hooks);
    const outstanding = new Map<number, string>();
    const items = new Map<string, Fields>();

    async function review(method: string, params: Fields, signal: AbortSignal) {
      const grant = method === 'item/permissions/requestApproval';
      check(
        grant ||
          method === 'item/commandExecution/requestApproval' ||
          method === 'item/fileChange/requestApproval',
        'Unsupported Codex request',
      );
      const active = () =>
        !!threadId &&
        !!turnId &&
        params.threadId === threadId &&
        params.turnId === turnId &&
        !state.finished &&
        !signal.aborted &&
        !hooks.signal.aborted;
      const item = items.get(params.itemId);
      let allowed = false;
      if (
        approvalPolicy === 'on-request' &&
        active() &&
        (params.availableDecisions == null ||
          (Array.isArray(params.availableDecisions) && params.availableDecisions.includes('accept')))
      ) {
        if (spec.binding_id) {
          try {
            const frozen = codexReview(method, params, item, spec.cwd);
            if (frozen && (await hooks.approveNative?.(frozen.request, signal)) === true)
              allowed = active() && items.get(params.itemId) === item && frozen.unchanged();
          } catch {
            // Missing evidence, runner interruption or a lost reply cannot grant access.
          }
        } else {
          const preview = approvalPreview(method, params, item);
          if (preview) allowed = (await hooks.approve?.(preview, signal)) === true && active();
        }
      }
      // Never grant a session-wide exemption or save a command/network rule.
      if (grant) return { permissions: allowed ? params.permissions : {}, scope: 'turn' };
      return { decision: allowed ? 'accept' : 'decline' };
    }

    function append(item: string, piece: string, complete = false) {
      if (item !== itemId) {
        if (itemId) hooks.emit('\n\n');
        itemId = item;
        partial = '';
      }
      if (complete) {
        // Codex repeats the entire public message after sending its deltas.
        answer = piece || partial;
        piece = answer.startsWith(partial) ? answer.slice(partial.length) : '';
      }
      if (piece) {
        size += Buffer.byteLength(piece);
        check(size <= LIMIT, 'Agent output exceeded 16 MiB');
        partial += piece;
        hooks.emit(piece);
      }
    }

    const rpc = new Rpc(
      proc,
      'Codex',
      (method, params) => {
        // Account updates are sparse and have no thread or turn identifier.
        if (method === 'account/rateLimits/updated') {
          const quota = codexQuota(params);
          if (quota.length) hooks.publish({ quota });
          return;
        }
        if (!threadId || params.threadId !== threadId || state.finished) return;
        const id = params.turnId ?? params.turn?.id;
        if (!id || (turnId && id !== turnId)) return;
        switch (method) {
          case 'thread/tokenUsage/updated': {
            if (!turnId) {
              if (spec.session) usage.restore(params.tokenUsage);
              break;
            }
            const snapshot = usage.update(params.tokenUsage);
            if (snapshot) hooks.publish({ usage: snapshot });
            break;
          }
          case 'turn/started':
            turnId = id;
            if (spec.binding_id) hooks.publish({ turn_id: id });
            break;
          case 'item/started':
            if (params.item?.type === 'commandExecution' || params.item?.type === 'fileChange')
              items.set(params.item.id, params.item);
            break;
          case 'item/agentMessage/delta':
            append(params.itemId, params.delta);
            break;
          case 'item/completed':
            items.delete(params.item?.id);
            if (params.item?.type === 'agentMessage') append(params.item.id, params.item.text, true);
            break;
          case 'turn/completed':
            state.finished = params.turn;
            hooks.publish({ can_steer: false });
        }
      },
      review,
    );
    proc.interrupt = () => {
      if (turnId && !state.finished) rpc.request('turn/interrupt', { threadId, turnId });
    };
    try {
      await initializeCodex(
        rpc,
        approvalPolicy === 'on-request' && (spec.binding_id ? !!hooks.approveNative : !!hooks.approve),
      );
      const thread = await rpc.call(spec.session ? 'thread/resume' : 'thread/start', {
        cwd: spec.cwd,
        ...(spec.binding_id &&
          mode === 'ask' && {
            runtimeWorkspaceRoots: [spec.cwd],
            config: {
              sandbox_workspace_write: {
                network_access: false,
                writable_roots: [],
                exclude_tmpdir_env_var: true,
                exclude_slash_tmp: true,
              },
            },
          }),
        approvalPolicy,
        approvalsReviewer,
        sandbox,
        model: spec.model,
        ...tier,
        ...(spec.session ? { threadId: spec.session, excludeTurns: true } : {}),
      });
      threadId = thread.thread?.id;
      check(threadId && (!spec.session || threadId === spec.session), 'Unexpected Codex thread');
      check(
        thread.approvalPolicy === approvalPolicy &&
          thread.sandbox?.type === type &&
          (!approvalsReviewer || thread.approvalsReviewer === approvalsReviewer),
        'Codex did not apply the requested permission mode',
      );
      if (spec.binding_id) {
        const policy = thread.sandbox;
        const matches = (paths?: string[]) =>
          paths === undefined || (Array.isArray(paths) && paths.every((path) => path === spec.cwd));
        check(
          (thread.cwd === undefined || thread.cwd === spec.cwd) &&
            (thread.thread.cwd === undefined || thread.thread.cwd === spec.cwd) &&
            (mode === 'full' ||
              (policy.networkAccess !== true &&
                matches(thread.runtimeWorkspaceRoots) &&
                matches(policy.writableRoots) &&
                policy.excludeTmpdirEnvVar !== false &&
                policy.excludeSlashTmp !== false)),
          'Codex returned a different workspace or sandbox scope',
        );
      }
      const { turn } = await rpc.call('turn/start', {
        threadId,
        input: inputs(spec.prompt, spec.images),
        model: spec.model,
        ...tier,
        ...(spec.effort ? { effort: spec.effort } : {}),
      });
      check(turn?.id && (!turnId || turn.id === turnId), 'Unexpected Codex turn');
      turnId = turn.id;
      hooks.onSteer(async (req) => {
        check(
          !state.finished && req.turn === turnId && !hooks.signal.aborted,
          'No matching active Codex turn',
        );
        check(!spec.binding_id || !req.images.length, 'Local attachments unavailable on bound Codex');
        check(outstanding.size < 16, 'Too many outstanding Codex requests');
        const id = rpc.request('turn/steer', {
          threadId,
          expectedTurnId: turnId,
          input: inputs(req.prompt, req.images),
        });
        outstanding.set(id, req.key);
        return receipts.register(req, true);
      });
      hooks.publish({ session: threadId, turn_id: turnId, can_steer: !state.finished });
      while (!state.finished) {
        const obj = await rpc.next();
        if (!obj) continue;
        const key = outstanding.get(obj.id);
        if (!key) continue;
        outstanding.delete(obj.id);
        try {
          const ack = rpc.result(obj, 'turn/steer');
          check(ack.turnId === turnId, 'Unexpected turn acknowledgement');
          receipts.finish(key);
        } catch (err) {
          receipts.finish(key, err as Error);
        }
      }
      const result = state.finished;
      check(result.status === 'completed', result.error?.message || 'Codex turn ' + result.status);
      return { answer: answer || partial, session: threadId };
    } finally {
      receipts.close();
    }
  });
}
