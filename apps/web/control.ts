import { digest } from '../../packages/protocol/index.js';
import { UnknownOperation, type Remote } from '../../packages/protocol/remote.js';
import type {
  Binding,
  Catalog,
  ControlCapabilities,
  Device,
  Job,
  ReviewService,
  Speed,
  ToolActivity,
} from '../../packages/protocol/jobs.js';
import { enqueueRevocation } from './revocations';

export type WebControlMode = 'read-only' | 'ask' | 'server' | 'yolo';
export type ControlScope = 'workspace' | 'full';

export type ControlDraft = {
  target: string;
  workspace: string;
  mode: WebControlMode;
  scope: ControlScope;
  goal: string;
  allowNativeDev?: boolean;
};

export type BindingStatus =
  'verifying' | 'valid' | 'invalid' | 'offline' | 'revoked' | 'revoke_unconfirmed';

export type BindingVerification = {
  status: BindingStatus;
  binding?: Binding;
  reason?: string;
  reviewChanged?: boolean;
};

export type ApprovalSummary = {
  id: string;
  action: string;
  job_id?: string;
  state: 'pending' | 'reviewing';
  expires_at: number;
  action_digest: string;
};

export type ApprovalPage = {
  id: string;
  action_digest: string;
  text: string;
  next_cursor?: number;
};

export type LoadedApproval = {
  id: string;
  action_digest: string;
  rawText: string;
  parsed?: Record<string, unknown>;
  pages: number;
  complete: boolean;
  mismatch?: boolean;
  error?: string;
};

export type ActivityPage = {
  items: ToolActivity[];
  cursor: number;
  more: boolean;
};

export type GitHead = {
  commit: string | null;
  branch: string | null;
  error?: string;
};

export type GitPage = {
  text: string;
  next_cursor?: number;
  limitation?: string;
  before?: GitHead;
  after?: GitHead;
};

export type GitStatusEntry = {
  path: string;
  code: string;
  staged: boolean;
  unstaged: boolean;
  untracked: boolean;
};

export type ControlStartError =
  | { kind: 'unknown'; operation_id: string; message: string }
  | { kind: 'confirmed'; message: string; revokedFreshBinding: boolean };

export function defaultControlDraft(): ControlDraft {
  return {
    target: '',
    workspace: '',
    mode: 'ask',
    scope: 'workspace',
    goal: '',
    allowNativeDev: false,
  };
}

export function supportsNativeDevOptIn(mode: WebControlMode): boolean {
  return mode === 'ask' || mode === 'server';
}

export function bindingSupportsNativeDev(binding: Pick<Binding, 'control_mode'>): boolean {
  return binding.control_mode === 'workspace' || binding.control_mode === 'full';
}

export function bindingAllowsNativeDev(
  binding?: Pick<Binding, 'control_mode' | 'allow_native_dev'>,
): boolean {
  return Boolean(binding && bindingSupportsNativeDev(binding) && binding.allow_native_dev === true);
}

export function intendedAllowNativeDev(draft: Pick<ControlDraft, 'mode' | 'allowNativeDev'>): boolean {
  return supportsNativeDevOptIn(draft.mode) && draft.allowNativeDev === true;
}

export function nextControlDraftMode(draft: ControlDraft, nextMode: WebControlMode): ControlDraft {
  return {
    ...draft,
    mode: nextMode,
    scope:
      nextMode === 'read-only'
        ? 'workspace'
        : nextMode === 'yolo'
          ? 'full'
          : draft.mode === 'yolo'
            ? 'workspace'
            : draft.scope,
    allowNativeDev: false,
  };
}

export function nextControlDraftTarget(
  draft: ControlDraft,
  target: string,
  workspace = '',
): ControlDraft {
  if (!target) return defaultControlDraft();
  return {
    target,
    workspace,
    mode: 'ask',
    scope: 'workspace',
    goal: draft.goal,
    allowNativeDev: false,
  };
}

export function persistedFreshControlDraft(draft: ControlDraft): ControlDraft {
  return {
    target: draft.target,
    workspace: draft.workspace,
    mode: draft.mode === 'yolo' ? 'ask' : draft.mode,
    scope: 'workspace',
    goal: draft.goal,
  };
}

export function toBindingSpec(
  mode: WebControlMode,
  scope: ControlScope,
): Pick<Binding, 'control_mode' | 'reviewer'> {
  switch (mode) {
    case 'read-only':
      return { control_mode: 'read-only', reviewer: 'none' };
    case 'ask':
      return { control_mode: scope, reviewer: 'user' };
    case 'server':
      return { control_mode: scope, reviewer: 'server' };
    case 'yolo':
      return { control_mode: 'yolo', reviewer: 'none' };
  }
}

export function fromBindingSpec(binding: Pick<Binding, 'control_mode' | 'reviewer'>): {
  mode: WebControlMode;
  scope: ControlScope;
} {
  if (binding.control_mode === 'read-only') return { mode: 'read-only', scope: 'workspace' };
  if (binding.control_mode === 'yolo') return { mode: 'yolo', scope: 'full' };
  const scope: ControlScope = binding.control_mode === 'full' ? 'full' : 'workspace';
  return { mode: binding.reviewer === 'server' ? 'server' : 'ask', scope };
}

export function controlModeLabel(mode: WebControlMode) {
  switch (mode) {
    case 'read-only':
      return '只读';
    case 'ask':
      return '我来审批';
    case 'server':
      return '替我审批';
    case 'yolo':
      return 'YOLO';
  }
}

export function controlModeHint(mode: WebControlMode) {
  switch (mode) {
    case 'read-only':
      return '仅限工作区读取、搜索、只读 Git 和只读 Review';
    case 'ask':
      return 'Hub 直接读取免审，Hub 直接写入与命令逐次交本人确认；默认仅允许只读 Codex';
    case 'server':
      return 'Hub 直接写入、命令等先经本机检查，再由中转模型评估或转人工；默认仅允许只读 Codex';
    case 'yolo':
      return '在目标机以当前系统用户直接操作，跳过全部 Hub 审批与目录限制';
  }
}

export function bindingModeLabel(binding: Pick<Binding, 'control_mode' | 'reviewer'>) {
  return controlModeLabel(fromBindingSpec(binding).mode);
}

export function controlScopeLabel(controlMode: Binding['control_mode']) {
  switch (controlMode) {
    case 'read-only':
      return '仅限工作区（只读）';
    case 'workspace':
      return '仅限工作区';
    case 'full':
      return '跨目录访问';
    case 'yolo':
      return '系统用户全部权限';
  }
}

export function bindingStatusLabel(status: BindingStatus) {
  switch (status) {
    case 'verifying':
      return '核验中';
    case 'valid':
      return '已绑定';
    case 'invalid':
      return '已失效';
    case 'offline':
      return '目标离线';
    case 'revoked':
      return '已解除';
    case 'revoke_unconfirmed':
      return '撤销未确认';
  }
}

export function remoteToolLabel(tool: string) {
  switch (tool) {
    case 'remote_list':
      return '列目录';
    case 'remote_read':
      return '读文件';
    case 'remote_search':
      return '搜索';
    case 'remote_edit':
      return '编辑文件';
    case 'remote_write':
      return '写入文件';
    case 'remote_delete':
      return '删除文件';
    case 'remote_move':
      return '移动文件';
    case 'remote_git_status':
      return 'Git 状态';
    case 'remote_exec':
      return '执行命令';
    case 'job_input':
      return '进程输入';
    case 'read_job':
      return '读取日志';
    case 'wait_job':
      return '等待命令';
    case 'stop_job':
      return '停止任务';
    case 'list_jobs':
      return '任务列表';
    case 'agent_spawn':
    case 'quick_dispatch':
      return '派发子代理';
    case 'agent_resume':
      return '续聊子代理';
    case 'agent_steer':
      return '追加指令';
    case 'agent_wait':
    case 'agent_wait_many':
      return '等待子代理';
    case 'agent_get':
      return '查看子代理';
    case 'agent_stop':
      return '停止子代理';
    case 'control_operation_get':
      return '查询回执';
    case 'capabilities':
      return '检查能力';
    default:
      return '';
  }
}

export function needsModeConfirmation(
  mode: WebControlMode,
  scope: ControlScope,
  allowNativeDev = false,
) {
  return (
    mode === 'yolo' || mode === 'server' || (mode === 'ask' && (scope === 'full' || allowNativeDev))
  );
}

export function canWebApproveJob(
  job: Pick<Job, 'owner' | 'approval_id' | 'binding_id' | 'remote_target'>,
  accountName: string,
) {
  if (!job.approval_id) return false;
  return job.owner === accountName || Boolean(job.binding_id || job.remote_target);
}

export function showRemoteControlBar(
  orchestrator: string,
  orchestratorCatalog: Catalog | undefined,
  devices: Device[],
  getCatalog: (name: string) => Catalog | undefined,
  agent: string,
  job?: Job,
) {
  if (job?.remote_target) return true;
  if (agent !== 'claude') return false;
  if (orchestratorCatalog?.control_v1) return true;
  return devices.some(
    (device) =>
      device.name !== orchestrator && device.online && getCatalog(device.name)?.control_v1?.enabled,
  );
}

export function availableModesForTarget(caps?: ControlCapabilities): WebControlMode[] {
  const modes: WebControlMode[] = ['read-only', 'ask'];
  if (caps?.review_v1) modes.push('server');
  if (caps?.allow_yolo) modes.push('yolo');
  return modes;
}

export function unsupportedModeReason(mode: WebControlMode, targetCaps?: ControlCapabilities): string {
  if (!targetCaps) return '';
  if (mode === 'yolo' && !targetCaps.allow_yolo) return '目标设备未启用 YOLO 模式，请手动切换执行模式';
  if (mode === 'server' && !targetCaps.review_v1)
    return '目标设备未启用中转代审服务，请手动切换执行模式';
  return '';
}

export function defaultGoalFromPrompt(prompt: string, explicitGoal: string) {
  const trimmedGoal = explicitGoal.trim();
  if (trimmedGoal) return trimmedGoal.slice(0, 200);
  const firstLine = prompt.trim().split(/\r?\n/, 1)[0]?.trim();
  return (firstLine || '跨设备控制任务').slice(0, 200);
}

export type StartValidationInput = {
  orchestratorCatalog?: Catalog;
  targetDevice?: Device;
  targetCatalog?: Catalog;
  draft: ControlDraft;
  boundJob?: Job;
  verification?: BindingVerification;
  attachmentsCount: number;
  hasDirectMention: boolean;
  prompt: string;
};

export function validateControlStart(
  input: StartValidationInput,
): { ok: true } | { ok: false; reason: string } {
  const {
    orchestratorCatalog,
    targetDevice,
    targetCatalog,
    draft,
    boundJob,
    verification,
    attachmentsCount,
    hasDirectMention,
    prompt,
  } = input;

  if (attachmentsCount > 0) {
    return {
      ok: false,
      reason: '跨设备严格远程模式不支持上传本机附件，请先移除附件后再发送',
    };
  }
  if (hasDirectMention) {
    return {
      ok: false,
      reason: '跨设备控制模式不支持句首 @设备 直达派单，请删除 @提及或切回单机模式',
    };
  }
  if (!orchestratorCatalog?.control_v1?.strict_remote) {
    return {
      ok: false,
      reason: '当前调度机不支持严格远程模式，禁止降级为普通启动',
    };
  }

  if (boundJob?.remote_target) {
    if (!targetDevice?.online) {
      return { ok: false, reason: '目标设备离线，已暂停新操作' };
    }
    if (!verification || verification.status === 'verifying') {
      return { ok: false, reason: '正在核验目标设备上的绑定状态，请稍候' };
    }
    if (verification.status === 'revoke_unconfirmed') {
      return { ok: false, reason: '绑定撤销尚未确认，已暂停新操作，请等待恢复连接后核对' };
    }
    if (verification.status !== 'valid') {
      return {
        ok: false,
        reason: verification.reason || '当前绑定已失效或已解除，请重新授权后再开始新操作',
      };
    }
    if (!prompt.trim()) {
      return { ok: false, reason: '请输入任务内容' };
    }
    return { ok: true };
  }

  if (!draft.target) {
    return { ok: false, reason: '请选择操控目标设备' };
  }
  if (!targetDevice?.online) {
    return { ok: false, reason: '目标设备离线，恢复在线后可发起跨设备控制' };
  }
  const caps = targetCatalog?.control_v1;
  if (!caps?.enabled) {
    return { ok: false, reason: '目标设备未开启跨设备直控能力' };
  }
  if (!draft.workspace.trim()) {
    return { ok: false, reason: '请选择或输入目标设备的工作区目录' };
  }
  if (draft.mode === 'yolo' && !caps.allow_yolo) {
    return { ok: false, reason: '目标设备未启用 YOLO 模式' };
  }
  if (draft.mode === 'server' && !caps.review_v1) {
    return { ok: false, reason: '目标设备未启用中转代审服务' };
  }
  if (!prompt.trim()) {
    return { ok: false, reason: '请输入任务内容' };
  }
  return { ok: true };
}

export function isBindingExpired(binding: Pick<Binding, 'expires_at'>, nowMs = Date.now()) {
  return Number.isFinite(binding.expires_at) && binding.expires_at * 1000 <= nowMs;
}

export async function verifyBindingWithCatalog(
  remote: Pick<Remote, 'peer'>,
  snapshot: Binding,
  nowMs = Date.now(),
): Promise<BindingVerification> {
  try {
    const caps = await remote.peer<Catalog>(snapshot.target, 'catalog', {
      binding_id: snapshot.binding_id,
    });
    const liveBinding = caps?.binding;
    if (!liveBinding || liveBinding.binding_id !== snapshot.binding_id) {
      return {
        status: 'invalid',
        reason: '目标设备未返回有效绑定记录，历史授权无法恢复',
      };
    }
    if (isBindingExpired(liveBinding, nowMs)) {
      return {
        status: 'invalid',
        binding: liveBinding,
        reason: '该对话绑定已到期，请重新授权',
      };
    }
    if (liveBinding.reviewer === 'server') {
      const currentFp = caps.control_v1?.review_v1?.fingerprint;
      if (!currentFp) {
        return {
          status: 'invalid',
          binding: liveBinding,
          reviewChanged: true,
          reason: '目标设备的中转代审服务已关闭，原代审授权已失效，请重新授权',
        };
      }
      if (liveBinding.fingerprint && currentFp !== liveBinding.fingerprint) {
        return {
          status: 'invalid',
          binding: liveBinding,
          reviewChanged: true,
          reason: '代审提供方、模型或配置已变更，原代审授权已失效，请重新确认授权',
        };
      }
    }
    return {
      status: 'valid',
      binding: liveBinding,
    };
  } catch (error) {
    return {
      status: 'invalid',
      reason: error instanceof Error ? error.message : String(error),
    };
  }
}

export class UnconfirmedRevocationError extends Error {
  constructor(
    message: string,
    readonly target: string,
    readonly bindingId: string,
    readonly operationId?: string,
  ) {
    super(message);
    this.name = 'UnconfirmedRevocationError';
  }
}

async function rollbackFreshBinding(
  remote: Pick<Remote, 'mutate'>,
  target: string,
  bindingId: string,
): Promise<{ revoked: true } | { revoked: false; operationId?: string; detail: string }> {
  try {
    await remote.mutate(target, 'control.revoke', { binding_id: bindingId });
    return { revoked: true };
  } catch (error) {
    const operationId = error instanceof UnknownOperation ? error.operation_id : undefined;
    try {
      enqueueRevocation(target, bindingId, operationId);
    } catch {
      // Never suppress reporting an unconfirmed revocation if queuing fails.
    }
    const detail =
      error instanceof UnknownOperation
        ? `撤销结果未知（操作 ID：${error.operation_id}）`
        : error instanceof Error
          ? error.message
          : String(error);
    return { revoked: false, operationId, detail };
  }
}

function formatUnconfirmedRollback(reason: string, detail: string): string {
  return `${reason}；新建绑定撤销尚未确认（${detail}），切勿认为撤销成功，已加入重试队列，待连接恢复后自动重试`;
}

function incompatibleNewBindingReason(
  opened: Binding | undefined,
  expected: {
    target: string;
    orchestrator: string;
    control_mode: Binding['control_mode'];
    reviewer: Binding['reviewer'];
    requiresNativeDevReply: boolean;
    wantNativeDev: boolean;
    fingerprint?: string;
    systemUser?: string;
  },
): string | null {
  if (!opened || typeof opened.binding_id !== 'string' || !opened.binding_id.trim()) {
    return '目标设备未返回有效的绑定记录';
  }
  if (opened.target !== expected.target) {
    return `目标设备返回了非预期的绑定目标（${opened.target || '空'}）`;
  }
  if (opened.orchestrator !== expected.orchestrator) {
    return `目标设备返回了非预期的调度机标识（${opened.orchestrator || '空'}）`;
  }
  if (opened.control_mode !== expected.control_mode || opened.reviewer !== expected.reviewer) {
    return '目标设备返回的执行模式或审批方式与所选设置不一致';
  }
  if (expected.control_mode === 'yolo') {
    if (typeof opened.system_user !== 'string' || !opened.system_user.trim()) {
      return '目标设备未返回有效的 YOLO 系统用户';
    }
    if (expected.systemUser !== undefined && opened.system_user !== expected.systemUser) {
      return `目标设备返回的系统用户（${opened.system_user}）与已确认的 YOLO 账号（${expected.systemUser}）不一致`;
    }
  }
  if (
    expected.reviewer === 'server' &&
    expected.fingerprint &&
    opened.fingerprint &&
    opened.fingerprint !== expected.fingerprint
  ) {
    return '目标设备返回的代审配置指纹与所选不一致';
  }
  if (expected.requiresNativeDevReply && opened.allow_native_dev !== expected.wantNativeDev) {
    if (typeof opened.allow_native_dev !== 'boolean') {
      return '目标设备未返回有效的原生 Codex 开发权限字段（可能版本过旧或不兼容）';
    }
    return expected.wantNativeDev
      ? '目标设备未确认开启原生 Codex 开发权限'
      : '目标设备返回的原生 Codex 开发权限与预期不一致';
  }
  return null;
}

export async function openAndStartControlled(params: {
  remote: Pick<Remote, 'mutate'>;
  orchestrator: string;
  orchestratorWorkspace: string;
  prompt: string;
  model: string;
  effort: string;
  speed?: Speed;
  parentJobId?: string;
  existingBinding?: Binding;
  draft?: ControlDraft;
  reviewService?: ReviewService;
  confirmedSystemUser?: string;
}): Promise<{ job: Job; binding: Binding }> {
  const {
    remote,
    orchestrator,
    orchestratorWorkspace,
    prompt,
    model,
    effort,
    speed,
    parentJobId,
    existingBinding,
    draft,
    reviewService,
    confirmedSystemUser,
  } = params;

  let binding = existingBinding;
  let openedFresh = false;
  let bindingTarget = existingBinding?.target ?? '';

  if (!binding) {
    if (!draft) throw Error('缺少跨设备控制配置');
    bindingTarget = draft.target;
    const { control_mode, reviewer } = toBindingSpec(draft.mode, draft.scope);
    if (
      control_mode === 'yolo' &&
      (typeof confirmedSystemUser !== 'string' || !confirmedSystemUser.trim())
    ) {
      throw Error('未确认目标设备的 YOLO 系统用户，请刷新设备状态后重试');
    }
    const goal = defaultGoalFromPrompt(prompt, draft.goal);
    const requiresNativeDevReply = bindingSupportsNativeDev({ control_mode });
    const wantNativeDev = intendedAllowNativeDev(draft);
    const opened = await remote.mutate<Binding>(bindingTarget, 'control.open', {
      orchestrator,
      workspace: draft.workspace.trim(),
      control_mode,
      reviewer,
      goal,
      confirmed: true,
      ...(wantNativeDev ? { allow_native_dev: true } : {}),
      ...(reviewer === 'server' && reviewService?.fingerprint
        ? { fingerprint: reviewService.fingerprint }
        : {}),
    });
    const incompatibility = incompatibleNewBindingReason(opened, {
      target: bindingTarget,
      orchestrator,
      control_mode,
      reviewer,
      requiresNativeDevReply,
      wantNativeDev,
      fingerprint: reviewService?.fingerprint,
      systemUser: control_mode === 'yolo' ? confirmedSystemUser : undefined,
    });
    if (incompatibility) {
      const bindingId = typeof opened?.binding_id === 'string' ? opened.binding_id.trim() : '';
      if (bindingId && bindingTarget) {
        const rollback = await rollbackFreshBinding(remote, bindingTarget, bindingId);
        if (!rollback.revoked) {
          throw new UnconfirmedRevocationError(
            formatUnconfirmedRollback(`${incompatibility}，已中止启动`, rollback.detail),
            bindingTarget,
            bindingId,
            rollback.operationId,
          );
        }
        throw Error(`${incompatibility}，已撤销本次绑定并中止启动`);
      }
      throw Error(`${incompatibility}，已中止启动`);
    }
    binding = opened;
    openedFresh = true;
  }

  try {
    const job = await remote.mutate<Job>(orchestrator, 'control.start', {
      target: bindingTarget,
      binding_id: binding.binding_id,
      prompt,
      model,
      effort,
      ...(speed ? { speed } : {}),
      workspace: orchestratorWorkspace,
      ...(parentJobId ? { parent: parentJobId } : {}),
      agent: 'claude',
    });
    return { job, binding };
  } catch (error) {
    // Confirmed control.start failure must revoke a freshly opened binding.
    // UnknownOperation must NOT revoke because start may have succeeded on the orchestrator.
    if (openedFresh && !(error instanceof UnknownOperation)) {
      const rollback = await rollbackFreshBinding(remote, bindingTarget, binding.binding_id);
      if (!rollback.revoked) {
        const startMessage = error instanceof Error ? error.message : String(error);
        throw new UnconfirmedRevocationError(
          formatUnconfirmedRollback(startMessage, rollback.detail),
          bindingTarget,
          binding.binding_id,
          rollback.operationId,
        );
      }
    }
    throw error;
  }
}

export async function revokeBindingSafe(
  remote: Pick<Remote, 'mutate'>,
  binding: Pick<Binding, 'target' | 'binding_id'>,
  targetOnline: boolean,
): Promise<{ status: 'revoked' | 'revoke_unconfirmed'; error?: string; operationId?: string }> {
  if (!targetOnline) {
    return {
      status: 'revoke_unconfirmed',
      error: '目标设备离线，撤销尚未确认，恢复连接后将自动核对',
    };
  }
  try {
    await remote.mutate(binding.target, 'control.revoke', { binding_id: binding.binding_id });
    return { status: 'revoked' };
  } catch (error) {
    if (error instanceof UnknownOperation) {
      return {
        status: 'revoke_unconfirmed',
        operationId: error.operation_id,
        error: `撤销结果未知（操作 ID：${error.operation_id}），请勿盲目认为已停止，稍后重新核对`,
      };
    }
    return {
      status: 'revoke_unconfirmed',
      error: error instanceof Error ? error.message : String(error),
    };
  }
}

// Support up to 64 MiB writes including JSON/base64 escaping at 64,000-char pages.
const MAX_APPROVAL_CHARS = 140 * 1024 * 1024;
const MAX_APPROVAL_PAGES = 4096;
const SHA256_HEX = /^[a-f0-9]{64}$/;
const approvalEncoder = new TextEncoder();

function isValidApprovalPayload(
  decoded: unknown,
  item: Pick<ApprovalSummary, 'id'> & { action?: string },
  expectedBindingId?: string,
): decoded is Record<string, unknown> {
  if (!decoded || typeof decoded !== 'object' || Array.isArray(decoded)) return false;
  const record = decoded as Record<string, unknown>;
  if (record.id !== item.id) return false;
  if (typeof record.binding_id !== 'string' || !record.binding_id) return false;
  if (expectedBindingId && record.binding_id !== expectedBindingId) return false;
  if (typeof record.action !== 'string' || !record.action) return false;
  if (item.action && record.action !== item.action) return false;
  const params = record.parameters;
  if (!params || typeof params !== 'object' || Array.isArray(params)) return false;
  if (Object.keys(params).length === 0) return false;
  return true;
}

export async function loadApprovalMaterial(
  remote: Pick<Remote, 'peer'>,
  target: string,
  item: Pick<ApprovalSummary, 'id' | 'action_digest'> & { action?: string },
  firstPage?: ApprovalPage,
  expectedBindingId?: string,
): Promise<LoadedApproval> {
  if (!SHA256_HEX.test(item.action_digest)) {
    return {
      id: item.id,
      action_digest: item.action_digest,
      rawText: '',
      pages: 0,
      complete: false,
      mismatch: true,
      error: '审批摘要格式无效，已禁用批准',
    };
  }

  let cursor: number | undefined;
  let expectedCursor = 0;
  let totalChars = 0;
  const chunks: string[] = [];
  let pages = 0;

  try {
    while (pages < MAX_APPROVAL_PAGES) {
      const page =
        pages === 0 && firstPage
          ? firstPage
          : await remote.peer<ApprovalPage>(target, 'approval.get', {
              id: item.id,
              ...(cursor !== undefined ? { cursor } : {}),
            });
      pages++;
      if (!page || page.id !== item.id || page.action_digest !== item.action_digest) {
        return {
          id: item.id,
          action_digest: item.action_digest,
          rawText: chunks.join(''),
          pages,
          complete: false,
          mismatch: true,
          error: '审批材料摘要与队列不一致，内容可能已变更，已禁用批准',
        };
      }
      if (typeof page.text !== 'string') {
        return {
          id: item.id,
          action_digest: item.action_digest,
          rawText: chunks.join(''),
          pages,
          complete: false,
          error: '审批材料格式无效，已禁用批准',
        };
      }
      if (page.next_cursor !== undefined && page.text.length === 0) {
        return {
          id: item.id,
          action_digest: item.action_digest,
          rawText: chunks.join(''),
          pages,
          complete: false,
          error: '审批材料出现空分页，内容不完整，已禁用批准',
        };
      }
      if (totalChars + page.text.length > MAX_APPROVAL_CHARS) {
        return {
          id: item.id,
          action_digest: item.action_digest,
          rawText: '',
          pages,
          complete: false,
          error: '审批材料超出可核验大小上限，已禁用批准',
        };
      }
      chunks.push(page.text);
      totalChars += page.text.length;

      if (page.next_cursor === undefined) {
        const rawText = chunks.join('');
        const actualDigest = await digest(approvalEncoder.encode(rawText));
        if (actualDigest !== item.action_digest) {
          return {
            id: item.id,
            action_digest: item.action_digest,
            rawText,
            pages,
            complete: false,
            mismatch: true,
            error: '审批材料 SHA-256 校验失败，内容可能已被篡改，已禁用批准',
          };
        }
        let decoded: unknown;
        try {
          decoded = JSON.parse(rawText);
        } catch {
          return {
            id: item.id,
            action_digest: item.action_digest,
            rawText,
            pages,
            complete: false,
            error: '审批材料 JSON 不完整或损坏，已禁用批准',
          };
        }
        if (!isValidApprovalPayload(decoded, item, expectedBindingId)) {
          return {
            id: item.id,
            action_digest: item.action_digest,
            rawText,
            pages,
            complete: false,
            mismatch: true,
            error: '审批材料缺少必要字段或与待审项不匹配，已禁用批准',
          };
        }
        return {
          id: item.id,
          action_digest: item.action_digest,
          rawText,
          parsed: decoded,
          pages,
          complete: true,
        };
      }

      if (
        typeof page.next_cursor !== 'number' ||
        !Number.isFinite(page.next_cursor) ||
        !Number.isSafeInteger(page.next_cursor) ||
        page.next_cursor <= expectedCursor ||
        page.next_cursor !== totalChars
      ) {
        return {
          id: item.id,
          action_digest: item.action_digest,
          rawText: chunks.join(''),
          pages,
          complete: false,
          error: '审批材料分页游标异常或存在缺页，已禁用批准',
        };
      }
      expectedCursor = page.next_cursor;
      cursor = page.next_cursor;
    }
    return {
      id: item.id,
      action_digest: item.action_digest,
      rawText: '',
      pages,
      complete: false,
      error: '审批材料超过最大页数限制，未完整加载，已禁用批准',
    };
  } catch (error) {
    return {
      id: item.id,
      action_digest: item.action_digest,
      rawText: chunks.join(''),
      pages,
      complete: false,
      error: error instanceof Error ? error.message : String(error),
    };
  }
}

export function canApproveMaterial(
  item: Pick<ApprovalSummary, 'id' | 'state' | 'expires_at' | 'action_digest'>,
  loaded: LoadedApproval | undefined,
  bindingValid: boolean,
  targetOnline: boolean,
  nowMs = Date.now(),
) {
  if (!targetOnline || !bindingValid) return false;
  if (item.state !== 'pending') return false;
  if (Number.isFinite(item.expires_at) && item.expires_at * 1000 <= nowMs) return false;
  if (!loaded || !loaded.complete || loaded.mismatch || loaded.error) return false;
  return loaded.id === item.id && loaded.action_digest === item.action_digest;
}

export function isTurnWideApproval(loaded?: LoadedApproval) {
  const parsed = loaded?.parsed;
  if (!parsed) return false;
  const scope = typeof parsed.scope === 'string' ? parsed.scope : '';
  const duration = typeof parsed.duration === 'string' ? parsed.duration : '';
  return (
    parsed.turn_wide === true ||
    parsed.for_turn === true ||
    /turn|session/i.test(scope) ||
    /turn|session/i.test(duration)
  );
}

const terminalActivityStates = new Set<ToolActivity['state']>(['done', 'failed', 'unknown']);

export function mergeToolActivities(existing: ToolActivity[], incoming: ToolActivity[]): ToolActivity[] {
  const byId = new Map<string, ToolActivity>();
  const order: string[] = [];
  for (const item of [...existing, ...incoming]) {
    if (!item?.tool_use_id) continue;
    const prev = byId.get(item.tool_use_id);
    if (!prev) {
      byId.set(item.tool_use_id, item);
      order.push(item.tool_use_id);
      continue;
    }
    const prevTerminal = terminalActivityStates.has(prev.state);
    const nextTerminal = terminalActivityStates.has(item.state);
    // Do not regress a terminal tool state back to running on out-of-order delivery.
    if (prevTerminal && !nextTerminal) continue;
    if (prevTerminal && nextTerminal && item.at < prev.at) continue;
    byId.set(item.tool_use_id, {
      ...prev,
      ...item,
      at: Math.max(prev.at, item.at),
    });
  }
  return order
    .map((key) => byId.get(key)!)
    .sort((a, b) => b.at - a.at || a.tool_use_id.localeCompare(b.tool_use_id));
}

export function parseGitStatusPorcelain(text: string): {
  staged: GitStatusEntry[];
  unstaged: GitStatusEntry[];
  untracked: GitStatusEntry[];
} {
  const staged: GitStatusEntry[] = [];
  const unstaged: GitStatusEntry[] = [];
  const untracked: GitStatusEntry[] = [];
  for (const rawLine of text.split(/\r?\n/)) {
    if (rawLine.length < 4) continue;
    const x = rawLine[0];
    const y = rawLine[1];
    const path = rawLine.slice(3);
    if (!path) continue;
    if (x === '?' && y === '?') {
      untracked.push({ path, code: '??', staged: false, unstaged: false, untracked: true });
      continue;
    }
    const isStaged = x !== ' ' && x !== '?';
    const isUnstaged = y !== ' ' && y !== '?';
    if (isStaged) {
      staged.push({ path, code: x, staged: true, unstaged: isUnstaged, untracked: false });
    }
    if (isUnstaged) {
      unstaged.push({ path, code: y, staged: isStaged, unstaged: true, untracked: false });
    }
  }
  return { staged, unstaged, untracked };
}

export function parseCommittedStatPaths(text: string): string[] {
  const paths: string[] = [];
  for (const line of text.split(/\r?\n/)) {
    const match = /^\s*(.+?)\s+\|\s+(?:\d+|Bin\b)/.exec(line);
    if (!match) continue;
    const candidate = match[1].trim();
    if (candidate && !candidate.startsWith('...')) paths.push(candidate);
  }
  return paths;
}

export function formatLimitation(limitation?: string) {
  if (!limitation) return '';
  return limitation
    .replace(/Branch changed/g, '任务期间分支已切换')
    .replace(/Non-linear or rewritten history/g, '提交历史非单线或发生改写')
    .replace(/Git HEAD unavailable/g, '无法读取 Git HEAD（非 Git 仓库或 Git 不可用）')
    .replace(/Commit changes unavailable/g, '无法采集提交变更')
    .replace(/Could not save commit changes/g, '未能保存提交差异快照');
}

export function formatExpiryRemaining(expiresAtSeconds: number, nowMs = Date.now()) {
  if (!Number.isFinite(expiresAtSeconds)) return '';
  const diffSec = Math.floor(expiresAtSeconds - nowMs / 1000);
  if (diffSec <= 0) return '已过期';
  if (diffSec < 60) return `剩余 ${diffSec} 秒`;
  const mins = Math.floor(diffSec / 60);
  if (mins < 60) return `剩余 ${mins} 分钟`;
  const hours = Math.floor(mins / 60);
  const remMins = mins % 60;
  return remMins ? `剩余 ${hours} 小时 ${remMins} 分` : `剩余 ${hours} 小时`;
}

export function formatUnknownOperationHint(error: unknown) {
  if (error instanceof UnknownOperation) {
    return `结果未知，请先核查状态再决定下一步，切勿重复提交（操作 ID：${error.operation_id}）`;
  }
  return '';
}
