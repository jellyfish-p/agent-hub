import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { AlertCircle, ArrowUp, LoaderCircle, Lock, Plus, X } from 'lucide-react';
import { toast } from 'sonner';
import { Button } from '@/components/ui/button';
import { InputGroup, InputGroupAddon, InputGroupTextarea } from '@/components/ui/input-group';
import { Label } from '@/components/ui/label';
import { cn } from '@/lib/utils';
import { MAX_FILE } from '../../packages/protocol/index.js';
import { UnknownOperation, type Remote } from '../../packages/protocol/remote.js';
import { selectionFor, selectionDetails, refreshSelection, type Selection } from './agentSelection';
import {
  defaultControlDraft,
  formatUnknownOperationHint,
  needsModeConfirmation,
  openAndStartControlled,
  showRemoteControlBar,
  UnconfirmedRevocationError,
  validateControlStart,
  type BindingVerification,
  type ControlDraft,
} from './control';
import type { DirectPick } from './drafts';
import { Choice } from './Choice';
import { FilePicker } from './FilePicker';
import { useFleet, type Preset } from './fleet';
import { HarnessSelect } from './HarnessSelect';
import { harnessName } from './harnesses';
import { MentionBar } from './MentionBar';
import { MentionMenu, buildMentionItems } from './MentionMenu';
import { mentionQuery, parseMentions, referencePrompt, type Mention } from './mentions';
import { ModelPicker } from './ModelPicker';
import { PermissionPicker } from './PermissionPicker';
import { QuotaStrip } from './QuotaStrip';
import { ModeConfirmDialog, RemoteTargetBar } from './RemoteTargetBar';
import { isRevocationConfirmed, isRevocationPending, useRevocationStatus } from './revocations';
import { usePageNavigation, workspacePath } from './routes';
import {
  live,
  message,
  type Attachment,
  type Catalog,
  type Conversation,
  type Job,
  type Session,
} from './types';

const priorities = [
  ['next', '尽快', '当前工具运行结束后尽快处理'],
  ['now', '立即', '优先处理，可能中断当前工作'],
  ['later', '下一轮', '本轮结束后再处理'],
];

function claudeReceipt(delivery: string, priority?: string) {
  const name = priorities.find(([key]) => key === priority)?.[1];
  const state =
    delivery === 'confirmed'
      ? 'Claude Code 已接收'
      : delivery === 'rejected'
        ? 'Claude Code 未接受追加指令，请查看输出'
        : '已发送，等待 Claude Code 确认';
  return name ? state + ' · ' + name : state;
}
function steerHint(job: Job, available: boolean, steer: boolean) {
  if (!available) return '设备离线，重新连接后可继续查看';
  if (job.state === 'stopping') return '任务正在停止';
  if (!live(job) && job.state !== 'done') return '任务已结束，点击「新任务」重新开始';
  if (job.agent === 'claude' && job.last_steer_delivery) {
    const receipt = claudeReceipt(job.last_steer_delivery, job.last_steer_priority);
    return job.last_steer ? receipt + ' · ' + job.last_steer : receipt;
  }
  if (job.last_steer_delivery === 'sent') return '已发送到 agy，等待 ACP 确认';
  if (job.last_steer_delivery === 'rejected') return 'agy 未接受最近的追加指令，请查看输出';
  const count = job.steer_count
    ? '已追加 ' + job.steer_count + ' 次' + (job.last_steer ? ' · ' + job.last_steer : '')
    : '';
  if (job.state === 'done') return count;
  if (steer) return count || '可向当前任务追加文字和附件';
  if (job.state === 'queued' || job.supports_steer) return '正在等待客户端接受追加指令';
  return '当前客户端仅支持完成后续聊';
}

function stripFirstMention(prompt: string, [first, ...rest]: Mention[]) {
  const before = prompt.slice(0, first.start).trim();
  const after = prompt.slice(first.end).trim();
  return { text: [before, after].filter(Boolean).join(' '), rest };
}

type Props = {
  session: Session;
  hidden: boolean;
  wide?: boolean;
  catalog?: Catalog;
  job?: Job;
  hasWorkspaceHistory?: boolean;
  workspace?: string;
  nativeConv?: Conversation;
  onNativeContinued?: (job: Job) => void;
  selection?: Selection;
  setSelection: (s: Selection) => void;
  attachments: Attachment[];
  setAttachments: (files: Attachment[]) => void;
  prompt: string;
  setPrompt: (value: string) => void;
  directPick?: DirectPick;
  setDirectPick: (pick: DirectPick | undefined) => void;
  mentionMode: 'auto' | 'direct' | 'reference';
  setMentionMode: (value: 'auto' | 'direct' | 'reference') => void;
  controlDraft?: ControlDraft;
  setControlDraft?: (next: ControlDraft) => void;
  bindingVerification?: BindingVerification;
  revokingBinding?: boolean;
  pendingApprovalsCount?: number;
  runningChildrenCount?: number;
  showControlDrawerTrigger?: boolean;
  onOpenControlPanel?: () => void;
  onRevokeBinding?: () => void;
  onReauthorizeBinding?: (seed: Pick<ControlDraft, 'target' | 'workspace'>) => void;
  onRetryVerifyBinding?: () => void;
  guard: () => () => boolean;
  select: (next: Job) => void;
  clearDraft: () => void;
};
type Ack = { accepted: boolean; id: string; turn_id: string; delivery: string };

export function boundChildRevocationReason(
  target: string,
  bindingId: string | undefined,
  status?: { pending: boolean; confirmed: boolean },
): string {
  if (!target || !bindingId) return '';
  if (isRevocationPending(target, bindingId)) {
    return '该绑定撤销尚未确认，已暂停继续对话与追加指令；仍可查看输出或停止任务。';
  }
  if (isRevocationConfirmed(target, bindingId)) {
    return '该绑定已解除，不能继续对话或追加指令；仍可查看输出或停止任务。';
  }
  if (status?.pending) {
    return '该绑定撤销尚未确认，已暂停继续对话与追加指令；仍可查看输出或停止任务。';
  }
  if (status?.confirmed) {
    return '该绑定已解除，不能继续对话或追加指令；仍可查看输出或停止任务。';
  }
  return '';
}

export async function submitBoundChildJob(params: {
  remote: Pick<Remote, 'mutate'>;
  target: string;
  job: Pick<Job, 'id' | 'binding_id' | 'turn_id' | 'parent_orchestrator'>;
  prompt: string;
  steer: boolean;
  revocation?: { pending: boolean; confirmed: boolean };
}): Promise<{ kind: 'steered' } | { kind: 'started'; job: Job }> {
  const { remote, target, job, prompt, steer, revocation } = params;
  if (!job.binding_id) throw Error('缺少绑定标识');
  const blocked = boundChildRevocationReason(target, job.binding_id, revocation);
  if (blocked) throw Error(blocked);
  if (steer && job.turn_id) {
    const ack = await remote.mutate<Ack>(target, 'agent.steer', {
      binding_id: job.binding_id,
      id: job.id,
      message: prompt,
      expected_turn_id: job.turn_id,
    });
    if (!ack.accepted || ack.id !== job.id || ack.turn_id !== job.turn_id) {
      throw Error('未确认追加结果，请先查看任务状态');
    }
    return { kind: 'steered' };
  }
  // Resume bound target child via remote.mutate with binding_id + parent;
  // never pass review:true, permission, workspace, or local files.
  const started = await remote.mutate<Job>(target, 'agent.start', {
    binding_id: job.binding_id,
    ...(job.parent_orchestrator?.job_id ? { parent_job: job.parent_orchestrator.job_id } : {}),
    agent: 'codex',
    parent: job.id,
    prompt,
  });
  return { kind: 'started', job: started };
}

export function AgentForm({
  session,
  hidden,
  wide = true,
  catalog,
  job,
  hasWorkspaceHistory = false,
  workspace,
  nativeConv,
  onNativeContinued,
  selection = selectionFor(catalog),
  setSelection,
  attachments,
  setAttachments,
  prompt,
  setPrompt,
  directPick,
  setDirectPick,
  mentionMode,
  setMentionMode,
  controlDraft: externalControlDraft,
  setControlDraft: setExternalControlDraft,
  bindingVerification,
  revokingBinding = false,
  pendingApprovalsCount = 0,
  runningChildrenCount = 0,
  showControlDrawerTrigger = false,
  onOpenControlPanel,
  onRevokeBinding,
  onReauthorizeBinding,
  onRetryVerifyBinding,
  guard,
  select,
  clearDraft,
}: Props) {
  const { remote, target, available } = session;
  const fleet = useFleet();
  const navigate = usePageNavigation();
  const [waiting, setWaiting] = useState(false);
  const [progress, setProgress] = useState('');
  const [chosenPriority, setPriority] = useState('next');
  const [localControlDraft, setLocalControlDraft] = useState<ControlDraft>(defaultControlDraft);
  const [confirmOpen, setConfirmOpen] = useState(false);
  const [unknownOp, setUnknownOp] = useState<{ id: string; text: string } | null>(null);

  const controlDraft = externalControlDraft ?? localControlDraft;
  const setControlDraft = setExternalControlDraft ?? setLocalControlDraft;
  const boundSnapshot = job?.remote_target;
  const bound = Boolean(boundSnapshot);
  const boundChild = Boolean(job?.binding_id && !boundSnapshot);
  const boundChildRevocation = useRevocationStatus(
    boundChild ? target : '',
    boundChild ? (job?.binding_id ?? '') : '',
  );
  const boundChildRevoked = Boolean(
    boundChild && (boundChildRevocation.pending || boundChildRevocation.confirmed),
  );
  const boundChildRevokeReason = !boundChildRevoked
    ? ''
    : boundChildRevocation.pending
      ? '该绑定撤销尚未确认，已暂停继续对话与追加指令；仍可查看输出或停止任务。'
      : '该绑定已解除，不能继续对话或追加指令；仍可查看输出或停止任务。';
  const freshRemoteIntent = !job && !nativeConv && Boolean(controlDraft.target);
  const claudeAvailable = Boolean(catalog && Object.hasOwn(catalog.agents, 'claude'));
  const remoteClaudeBlocked =
    freshRemoteIntent && (selection.agent !== 'claude' || (Boolean(catalog) && !claudeAvailable));
  const remoteControlActive = bound || freshRemoteIntent;
  const strictNoFiles = remoteControlActive || boundChild;
  const controlBarVisible =
    !nativeConv &&
    (!job || bound) &&
    showRemoteControlBar(target, catalog, fleet.devices, fleet.catalog, selection.agent, job);

  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const composerRef = useRef<HTMLDivElement>(null);
  const menuRef = useRef<HTMLDivElement>(null);
  const composingRef = useRef(false);
  const pendingCursorRef = useRef<number | null>(null);
  const [cursor, setCursor] = useState(0);
  const [focused, setFocused] = useState(false);
  const [dismissed, setDismissed] = useState<{ start: number; kind: string } | null>(null);
  const [pickedId, setPickedId] = useState<string | null>(null);

  const { mentions, error: mentionError } = useMemo(
    () => parseMentions(prompt, fleet.devices),
    [prompt, fleet.devices],
  );
  const first = mentions[0];
  const autoDirect = !!first && prompt.slice(0, first.start).trim() === '';
  const hasLeadingMention = strictNoFiles && (autoDirect || (!!first && mentionMode === 'direct'));
  const direct =
    !strictNoFiles && !!first && (mentionMode === 'direct' || (mentionMode === 'auto' && autoDirect));
  const isCommand = direct && !!first.command;
  const directTarget = direct && first ? first.device.name : '';
  const directAgentHint = direct && first?.agent ? first.agent : '';
  const directCatalog = directTarget ? fleet.catalog(directTarget) : undefined;
  const directPresets = directTarget && !isCommand ? fleet.presets(directTarget) : [];
  const currentDevice = fleet.devices.find((d) => d.name === target);

  useEffect(() => {
    if (!prompt.includes('@') && mentionMode !== 'auto') setMentionMode('auto');
  }, [prompt, mentionMode, setMentionMode]);
  // A permission override belongs only to this uninterrupted direct dispatch.
  const matchesTarget =
    !isCommand && directPick?.target === directTarget && directPick.agentHint === directAgentHint;
  useLayoutEffect(() => {
    if (directPick && !matchesTarget) setDirectPick(undefined);
  }, [matchesTarget, directPick, setDirectPick]);

  const activeQuery = useMemo(
    () =>
      focused && !waiting && !strictNoFiles ? mentionQuery(prompt, cursor, fleet.devices) : undefined,
    [focused, waiting, strictNoFiles, prompt, cursor, fleet.devices],
  );
  const queryDismissed =
    !!activeQuery &&
    !!dismissed &&
    dismissed.start === activeQuery.start &&
    dismissed.kind === activeQuery.kind;
  const menuQuery = activeQuery && !queryDismissed ? activeQuery : undefined;
  const menuCatalog = menuQuery?.device ? fleet.catalog(menuQuery.device.name) : undefined;
  const menuItems = useMemo(
    () => (menuQuery ? buildMentionItems(menuQuery, fleet.devices, target, menuCatalog) : []),
    [menuQuery, fleet.devices, target, menuCatalog],
  );
  const enabledItems = useMemo(() => menuItems.filter((item) => !item.disabled), [menuItems]);
  const exact =
    menuQuery?.kind === 'device' &&
    fleet.devices.some(
      (d) =>
        d.name === menuQuery.query ||
        (d.alias && d.alias.toLowerCase() === menuQuery.query.toLowerCase()),
    );
  const activeItem =
    enabledItems.find((item) => item.id === pickedId) ??
    (exact
      ? enabledItems.find(
          (item) => item.token === '@' + mentions.find((m) => m.start === menuQuery.start)?.device.name,
        )
      : enabledItems[0]);
  const menuOpen = !!menuQuery;

  useEffect(() => {
    if (!menuOpen) return;
    const onOutside = (e: PointerEvent) => {
      const node = e.target as Node | null;
      if (composerRef.current?.contains(node) || menuRef.current?.contains(node)) return;
      setFocused(false);
    };
    document.addEventListener('pointerdown', onOutside, true);
    return () => document.removeEventListener('pointerdown', onOutside, true);
  }, [menuOpen]);

  useLayoutEffect(() => {
    const pos = pendingCursorRef.current;
    if (pos === null) return;
    pendingCursorRef.current = null;
    const el = textareaRef.current;
    if (el && !composingRef.current) {
      el.focus({ preventScroll: true });
      el.setSelectionRange(pos, pos);
    }
    setCursor(pos);
  }, [prompt]);

  const directSelection =
    matchesTarget && directCatalog && Object.hasOwn(directCatalog.agents, directPick.selection.agent)
      ? refreshSelection(directCatalog, directPick.selection)
      : selectionFor(directCatalog, directAgentHint || undefined);
  const activeCatalog = direct ? directCatalog : catalog;
  const activeSelection = direct ? directSelection : selection;

  function updateSelection(next: Selection) {
    if (direct) {
      let agentHint = directAgentHint;
      if (agentHint && next.agent !== agentHint) {
        agentHint = next.agent;
        setPrompt(
          prompt.slice(0, first.start) + '@' + directTarget + '/' + agentHint + prompt.slice(first.end),
        );
      }
      setDirectPick({
        target: directTarget,
        agentHint,
        selection: next,
      });
    } else {
      setSelection(next);
    }
  }

  function applyPreset(preset: Preset) {
    if (!direct || isCommand) return;
    updateSelection(selectionFor(directCatalog, preset.agent, preset));
  }

  function pickMention(token: string) {
    if (!menuQuery) return;
    const before = prompt.slice(0, menuQuery.start);
    const after = prompt.slice(cursor);
    const needsSpace = !after.startsWith(' ');
    const nextPrompt = before + token + (needsSpace ? ' ' : '') + after;
    const nextCursor = before.length + token.length + 1;
    setDismissed(null);
    setPickedId(null);
    if (nextPrompt === prompt) {
      const el = textareaRef.current;
      if (el) {
        el.focus({ preventScroll: true });
        el.setSelectionRange(nextCursor, nextCursor);
      }
      setCursor(nextCursor);
      return;
    }
    pendingCursorRef.current = nextCursor;
    setPrompt(nextPrompt);
  }

  const {
    agent,
    permission,
    model,
    entry,
    modes,
    permissionReady,
    validModel,
    values,
    effort,
    speeds,
    speed,
    sourceLabel,
    warning,
    notes,
    ready,
  } = selectionDetails(activeCatalog, activeSelection);
  const continuingNative = Boolean(!direct && !job && nativeConv);
  const compactComposer = Boolean(job || continuingNative);
  const supportsSwarm = agent === 'agy' && !!entry?.supports_swarm;
  const done = job?.state === 'done';
  const steer = job?.kind === 'agent' && job.state === 'running' && !!job.can_steer && !!job.turn_id;
  const boundChildCanResume = Boolean(boundChild && job?.agent === 'codex' && done);
  const boundChildCanSteer = Boolean(boundChild && steer);
  const directOnline = fleet.connected && !!first?.device.online;
  const locked = direct ? waiting || !directOnline : waiting || (!!job && !done);
  const harnessLocked = locked || continuingNative || bound || boundChild;
  const hint =
    direct || job?.approval_id || boundChildRevoked ? '' : job ? steerHint(job, available, steer) : '';
  const choices =
    !direct && steer && job.agent === 'claude'
      ? priorities.filter(([key]) => job.steer_priorities?.includes(key))
      : [];
  const [priority, , priorityHint] = choices.find(([key]) => key === chosenPriority) ?? choices[0] ?? [];
  useEffect(() => setPriority('next'), [job?.id, job?.turn_id]);
  useEffect(() => setUnknownOp(null), [job?.id, controlDraft.target, controlDraft.workspace]);

  const remoteTargetName = bound ? (boundSnapshot?.target ?? '') : controlDraft.target;
  const remoteTargetDevice = remoteTargetName
    ? fleet.devices.find((d) => d.name === remoteTargetName)
    : undefined;
  const remoteTargetCatalog = remoteTargetName ? fleet.catalog(remoteTargetName) : undefined;
  const verifiedBinding =
    boundSnapshot &&
    bindingVerification?.status === 'valid' &&
    bindingVerification.binding &&
    bindingVerification.binding.binding_id === boundSnapshot.binding_id &&
    bindingVerification.binding.target === boundSnapshot.target
      ? bindingVerification.binding
      : undefined;
  const matchedVerification = useMemo<BindingVerification | undefined>(() => {
    if (!boundSnapshot) return bindingVerification;
    if (
      bindingVerification &&
      (!bindingVerification.binding ||
        (bindingVerification.binding.binding_id === boundSnapshot.binding_id &&
          bindingVerification.binding.target === boundSnapshot.target))
    ) {
      return bindingVerification.status === 'valid' && !verifiedBinding
        ? { status: 'verifying', binding: boundSnapshot }
        : bindingVerification;
    }
    return { status: 'verifying', binding: boundSnapshot };
  }, [boundSnapshot, bindingVerification, verifiedBinding]);
  const controlValidation = useMemo(() => {
    if (!remoteControlActive) return { ok: true as const };
    return validateControlStart({
      orchestratorCatalog: catalog,
      targetDevice: remoteTargetDevice,
      targetCatalog: remoteTargetCatalog,
      draft: controlDraft,
      boundJob: job,
      verification: matchedVerification,
      attachmentsCount: attachments.length,
      hasDirectMention: hasLeadingMention,
      prompt: prompt || 'placeholder',
    });
  }, [
    remoteControlActive,
    catalog,
    remoteTargetDevice,
    remoteTargetCatalog,
    controlDraft,
    job,
    matchedVerification,
    attachments.length,
    hasLeadingMention,
    prompt,
  ]);
  const controlBlockedReason = !controlValidation.ok ? controlValidation.reason : '';
  const remoteTargetLabel = remoteTargetDevice?.alias || remoteTargetName;
  const remoteClaudeBlockedReason = !remoteClaudeBlocked
    ? ''
    : claudeAvailable
      ? `跨设备控制目标「${remoteTargetLabel}」仅支持由 Claude 发起，当前所选为 ${
          selection.agent ? harnessName(selection.agent) : '非 Claude 客户端'
        }，不会自动回退为单机任务。请重新选择 Claude，或显式切回单机派单。`
      : `跨设备控制目标「${remoteTargetLabel}」仅支持由 Claude 发起，当前调度机未检测到可用 Claude，不会自动回退为单机任务。请恢复 Claude 可用状态，或显式切回单机派单。`;
  const boundChildBlockedReason = boundChild
    ? boundChildRevokeReason
      ? boundChildRevokeReason
      : attachments.length > 0
        ? '跨设备绑定子任务不支持上传本机附件，请先移除附件后再发送'
        : hasLeadingMention
          ? '跨设备绑定子任务不支持句首 @设备 直达派单，请删除 @提及'
          : !boundChildCanSteer && !boundChildCanResume
            ? '请在调度机对应主任务的联动面板中管理此绑定子任务'
            : ''
    : '';
  const controlModelReady = Boolean(entry && validModel && (!values.length || !!effort));

  const stripped = useMemo(
    () => (direct ? stripFirstMention(prompt, mentions) : { text: prompt, rest: [] as Mention[] }),
    [direct, prompt, mentions],
  );
  const commandError =
    isCommand && first?.command
      ? stripped.text && attachments.length
        ? '命令模式不能附带额外文字和附件，请先清空后再执行'
        : stripped.text
          ? '命令模式不能附带额外文字，请删除多余文字后再执行'
          : attachments.length
            ? '命令模式不能附带附件，请先移除附件后再执行'
            : directCatalog && !directCatalog.commands.includes(first.command)
              ? `该设备未登记命令 :${first.command}`
              : ''
      : '';
  const blockReason =
    mentionError ||
    commandError ||
    (directAgentHint && directCatalog && !entry ? '请选择目标设备已安装的客户端' : '');
  const barNotice = direct
    ? !first.device.online
      ? '目标设备离线，恢复在线后可直达发送'
      : !isCommand && !directCatalog
        ? '正在加载目标设备的代理目录…'
        : !isCommand && entry && modes.length > 0 && !permissionReady
          ? '请先在下方选择本次直达任务的权限模式'
          : isCommand
            ? '将直接运行已登记命令，不切换当前页面'
            : '将创建全新任务并保持当前页面，不影响当前任务设置'
    : '';

  const valid =
    isCommand ||
    (remoteControlActive
      ? !remoteClaudeBlocked && controlModelReady && (!job || (done && job.agent === 'claude'))
      : boundChild
        ? boundChildCanResume
        : ready &&
          (direct ||
            (continuingNative && nativeConv
              ? agent === nativeConv.source
              : !job || (done && job.agent === agent))));
  const enabled =
    !blockReason &&
    !remoteClaudeBlocked &&
    !controlBlockedReason &&
    !boundChildBlockedReason &&
    !waiting &&
    (direct
      ? directOnline && !!directCatalog && valid && (isCommand || !!stripped.text)
      : available && (steer || valid));
  const agents = Object.keys(activeCatalog?.agents ?? {});
  const directLabel = first ? first.device.alias || first.device.name : '';
  const action = direct
    ? isCommand
      ? `在 ${directLabel} 执行 :${first.command}`
      : `直达 ${directLabel}`
    : continuingNative
      ? '继续原生会话'
      : !job
        ? remoteControlActive
          ? '发起跨设备任务'
          : '派发任务'
        : done
          ? '继续对话'
          : '追加指令';

  function add(files: FileList | null) {
    if (waiting || !files) return;
    if (strictNoFiles) {
      toast.error('跨设备严格远程模式不支持添加本机附件');
      return;
    }
    const next = attachments.slice();
    for (const file of files) {
      if (next.length >= 8) {
        toast('每次最多 8 个附件');
        break;
      }
      if (!file.size || file.size > MAX_FILE) {
        toast('文件须在 1 B 到 64 MiB 之间');
        continue;
      }
      next.push(file);
    }
    setAttachments(next);
  }

  async function runControlledSubmit() {
    if (remoteClaudeBlocked) {
      toast.error(remoteClaudeBlockedReason);
      return;
    }
    if (!prompt.trim()) return toast('请输入任务内容');
    const check = validateControlStart({
      orchestratorCatalog: catalog,
      targetDevice: remoteTargetDevice,
      targetCatalog: remoteTargetCatalog,
      draft: controlDraft,
      boundJob: job,
      verification: matchedVerification,
      attachmentsCount: attachments.length,
      hasDirectMention: hasLeadingMention,
      prompt,
    });
    if (!check.ok) {
      toast.error(check.reason);
      return;
    }
    const existingBinding = bound ? verifiedBinding : undefined;
    if (bound && !existingBinding) {
      toast.error('正在核验目标设备上的绑定状态，请稍候');
      return;
    }
    const current = guard();
    setWaiting(true);
    setUnknownOp(null);
    try {
      if (steer && job) {
        const ack = await remote.mutate<Ack>(target, 'agent.steer', {
          id: job.id,
          message: prompt,
          files: [],
          expected_turn_id: job.turn_id,
          ...(priority ? { priority } : {}),
        });
        if (!ack.accepted || ack.id !== job.id || ack.turn_id !== job.turn_id)
          throw Error('未确认追加结果，请先查看任务状态');
        if (current()) {
          clearDraft();
          setPriority('next');
          toast(claudeReceipt(ack.delivery, priority));
        }
        return;
      }

      const { job: started } = await openAndStartControlled({
        remote,
        orchestrator: target,
        orchestratorWorkspace: job?.workspace || workspace || catalog?.project || '',
        prompt,
        model,
        effort,
        speed,
        parentJobId: job?.id,
        existingBinding,
        draft: bound ? undefined : controlDraft,
        reviewService: remoteTargetCatalog?.control_v1?.review_v1,
        ...(!bound && controlDraft.mode === 'yolo'
          ? { confirmedSystemUser: remoteTargetCatalog?.control_v1?.system_user }
          : {}),
      });
      if (current()) {
        clearDraft();
        select(started);
      }
    } catch (error) {
      if (error instanceof UnknownOperation) {
        const hintText = formatUnknownOperationHint(error);
        setUnknownOp({ id: error.operation_id, text: hintText });
        toast.error(hintText);
      } else {
        const text = message(error);
        if (error instanceof UnconfirmedRevocationError) {
          setUnknownOp({ id: error.operationId || error.bindingId, text });
        }
        toast.error(text);
      }
    } finally {
      setWaiting(false);
      setProgress('');
    }
  }

  async function submit() {
    if (!enabled) return;
    if (remoteClaudeBlocked) {
      toast.error(remoteClaudeBlockedReason);
      return;
    }
    if (remoteControlActive) {
      if (!prompt.trim()) return toast('请输入任务内容');
      if (
        !bound &&
        needsModeConfirmation(controlDraft.mode, controlDraft.scope, controlDraft.allowNativeDev)
      ) {
        setConfirmOpen(true);
        return;
      }
      await runControlledSubmit();
      return;
    }
    if (boundChild && job?.binding_id) {
      const revokedReason = boundChildRevocationReason(target, job.binding_id, boundChildRevocation);
      if (revokedReason) {
        toast.error(revokedReason);
        return;
      }
      if (!prompt.trim()) return toast('请输入任务内容');
      if (attachments.length > 0) {
        toast.error('跨设备绑定子任务不支持上传本机附件，请先移除附件后再发送');
        return;
      }
      if (hasLeadingMention) {
        toast.error('跨设备绑定子任务不支持句首 @设备 直达派单，请删除 @提及');
        return;
      }
      if (!boundChildCanSteer && !boundChildCanResume) {
        toast.error('请在调度机对应主任务的联动面板中管理此绑定子任务');
        return;
      }
      const current = guard();
      setWaiting(true);
      setUnknownOp(null);
      try {
        const result = await submitBoundChildJob({
          remote,
          target,
          job,
          prompt,
          steer: boundChildCanSteer,
          revocation: boundChildRevocation,
        });
        if (current()) {
          clearDraft();
          if (result.kind === 'steered') {
            toast('指令已追加到绑定子任务');
          } else {
            select(result.job);
          }
        }
      } catch (error) {
        if (error instanceof UnknownOperation) {
          const hintText = formatUnknownOperationHint(error);
          setUnknownOp({ id: error.operation_id, text: hintText });
          toast.error(hintText);
        } else {
          toast.error(message(error));
        }
      } finally {
        setWaiting(false);
        setProgress('');
      }
      return;
    }
    if (direct && first) {
      const current = guard();
      setWaiting(true);
      try {
        const request = { target: first.device.name, current };
        if (prompt.slice(first.start, first.end).split(/[/:]/, 1)[0] !== '@' + first.device.name) {
          const fresh = parseMentions(prompt, await remote.request('devices'));
          if (
            fresh.error ||
            fresh.mentions[0]?.device.name !== request.target ||
            fresh.mentions[0]?.end !== first.end
          )
            throw Error(fresh.error || '设备名称已变化，请重新选择目标设备');
        }
        if (isCommand) {
          await fleet.dispatch({ ...request, command: first.command });
        } else {
          await fleet.dispatch({
            ...request,
            selection: { ...activeSelection, model, effort },
            attachments,
            prompt: referencePrompt(stripped.text, stripped.rest, fleet),
          });
        }
        if (current()) clearDraft();
      } catch (error) {
        toast.error(message(error));
      } finally {
        setWaiting(false);
      }
      return;
    }

    if (!prompt.trim()) return toast('请输入任务内容');
    const finalPrompt = mentions.length ? referencePrompt(prompt, mentions, fleet) : prompt;
    const current = guard();
    setWaiting(true);
    try {
      const ids: string[] = [];
      for (const file of attachments) {
        const receipt =
          'id' in file
            ? file
            : await remote.send(target, file.name, new Uint8Array(await file.arrayBuffer()), (p) =>
                setProgress(Math.round(p * 100) + '%'),
              );
        if (!current()) return toast('任务已切换，本次输入未发送');
        ids.push(receipt.id);
      }
      // The original turn may finish during an upload. Never reinterpret a
      // steer as resume, or send it to a newer turn or device.
      if (steer) {
        const ack = await remote.peer<Ack>(target, 'agent.steer', {
          id: job.id,
          message: finalPrompt,
          files: ids,
          expected_turn_id: job.turn_id,
          ...(priority ? { priority } : {}),
        });
        if (!ack.accepted || ack.id !== job.id || ack.turn_id !== job.turn_id)
          throw Error('未确认追加结果，请先查看任务状态');
        if (current()) {
          clearDraft();
          setPriority('next');
          toast(
            job.agent === 'claude'
              ? claudeReceipt(ack.delivery, priority)
              : ack.delivery === 'sent'
                ? '已发送到 agy，等待 ACP 确认'
                : '指令已追加到当前任务',
          );
        }
      } else if (continuingNative && nativeConv) {
        const started = await remote.peer<Job>(target, 'agent.start', {
          agent: nativeConv.source,
          model,
          effort,
          speed,
          ...(supportsSwarm ? { swarm: Boolean(activeSelection.swarm) } : {}),
          ...(permission !== undefined ? { permission } : {}),
          prompt: finalPrompt,
          files: ids,
          workspace: nativeConv.workspace || workspace,
          native_session: nativeConv.id,
        });
        if (current()) {
          clearDraft();
          (onNativeContinued ?? select)(started);
        }
      } else {
        const started = await remote.peer<Job>(target, 'agent.start', {
          agent,
          model,
          effort,
          speed,
          ...(supportsSwarm ? { swarm: Boolean(activeSelection.swarm) } : {}),
          permission,
          prompt: finalPrompt,
          files: ids,
          ...(!job && hasWorkspaceHistory && workspace ? { workspace } : {}),
          parent: job?.id || null,
        });
        if (current()) {
          clearDraft();
          select(started);
        }
      }
    } catch (error) {
      toast.error(message(error));
    } finally {
      setWaiting(false);
      setProgress('');
    }
  }

  return (
    <form
      id="agentForm"
      className={cn(
        'grid min-w-0 grid-cols-1',
        compactComposer ? 'gap-1.5 sm:gap-2' : 'gap-3 [@media(max-height:680px)]:gap-2',
      )}
      hidden={hidden}
      onSubmit={(e) => {
        e.preventDefault();
        void submit();
      }}
    >
      <div
        id="steerNote"
        className="flex min-w-0 items-center gap-2 text-xs text-muted-foreground sm:text-sm"
        role="status"
        hidden={!hint}
        title={hint}
      >
        {steer && available && <span className="size-2 shrink-0 rounded-full bg-primary" />}
        <span className="truncate">{hint}</span>
      </div>
      <div id="priorityRow" hidden={!priority} className="flex flex-wrap items-center gap-2">
        <Label htmlFor="priority" className="text-xs text-muted-foreground">
          优先级
        </Label>
        <Choice
          id="priority"
          label="优先级"
          className="w-auto"
          aria-describedby="priorityHint"
          value={priority || ''}
          disabled={!priority || !available || waiting}
          onValueChange={setPriority}
          options={choices.map(([value, name]) => ({ value, label: name + ' · ' + value }))}
        />
        <small
          id="priorityHint"
          aria-live="polite"
          className={cn(
            'flex-auto basis-24 text-xs text-balance text-muted-foreground',
            priority === 'now' && 'text-destructive',
          )}
        >
          {priorityHint}
        </small>
      </div>
      {continuingNative && nativeConv && (
        <div
          data-native-continue-bar="true"
          role="status"
          className="flex min-w-0 items-center gap-1.5 rounded-lg border border-accent-foreground/20 bg-secondary/50 px-2.5 py-1 text-[11px] leading-4 text-accent-foreground sm:rounded-xl sm:px-3 sm:text-xs"
        >
          <Lock className="size-3.5 shrink-0" aria-hidden="true" />
          <span className="min-w-0 truncate">
            {nativeConv.source === 'codex'
              ? '接续 Codex 原生会话 · 原权限未知时默认只读续聊，如需改权限请新建任务'
              : `接续 ${harnessName(nativeConv.source)} 原生会话 · 已锁定运行环境，可调整模型与权限`}
          </span>
        </div>
      )}
      {controlBarVisible && (
        <RemoteTargetBar
          session={session}
          orchestratorCatalog={catalog}
          job={job}
          draft={controlDraft}
          setDraft={setControlDraft}
          verification={matchedVerification}
          revoking={revokingBinding}
          disabled={waiting || (!!job && !done)}
          pendingApprovalsCount={pendingApprovalsCount}
          runningChildrenCount={runningChildrenCount}
          showDrawerTrigger={showControlDrawerTrigger}
          onOpenPanel={onOpenControlPanel}
          onRevoke={onRevokeBinding}
          onReauthorize={onReauthorizeBinding}
          onRetryVerify={onRetryVerifyBinding}
        />
      )}
      {boundChild && job?.binding_id && (
        <div
          id="boundChildBanner"
          data-bound-child-id={job.binding_id}
          role="status"
          className="flex min-w-0 flex-wrap items-center justify-between gap-2 rounded-xl border border-accent-foreground/25 bg-secondary/50 px-3 py-1.5 text-xs text-accent-foreground"
        >
          <span className="flex min-w-0 items-center gap-1.5">
            <Lock className="size-3.5 shrink-0" aria-hidden="true" />
            <span className="min-w-0 wrap-anywhere">
              {boundChildRevoked
                ? `跨设备绑定子任务（${job.binding_id.slice(0, 7)}）· ${
                    boundChildRevocation.pending ? '绑定撤销未确认' : '绑定已解除'
                  }`
                : boundChildCanResume || boundChildCanSteer
                  ? `跨设备绑定子任务（${job.binding_id.slice(0, 7)}）· 沿用原权限与绑定，不支持本机附件`
                  : `跨设备绑定子任务（${job.binding_id.slice(0, 7)}）· 请在调度机主任务的联动面板中继续或管理`}
            </span>
          </span>
          {job.parent_orchestrator && (
            <Button
              type="button"
              variant="outline"
              size="xs"
              className="h-7 shrink-0 rounded-lg bg-background text-xs"
              onClick={() =>
                navigate(
                  workspacePath(
                    job.parent_orchestrator!.device,
                    'agent',
                    job.parent_orchestrator!.job_id,
                  ),
                )
              }
            >
              前往调度机主任务
            </Button>
          )}
        </div>
      )}
      {boundChildRevoked && (
        <div
          id="boundChildRevokedBanner"
          data-bound-child-revoked={boundChildRevocation.pending ? 'pending' : 'confirmed'}
          role="alert"
          className={cn(
            'flex min-w-0 items-start gap-1.5 rounded-2xl border px-3 py-2 text-xs',
            boundChildRevocation.pending
              ? 'border-amber-600/35 bg-amber-50/90 text-amber-950'
              : 'border-destructive/30 bg-destructive/8 text-destructive',
          )}
        >
          <AlertCircle
            className={cn(
              'mt-0.5 size-3.5 shrink-0',
              boundChildRevocation.pending ? 'text-amber-700' : 'text-destructive',
            )}
            aria-hidden="true"
          />
          <span className="min-w-0 wrap-anywhere">{boundChildRevokeReason}</span>
        </div>
      )}
      {unknownOp && (
        <div
          id="unknownOperationBanner"
          role="alert"
          data-operation-id={unknownOp.id}
          className="flex min-w-0 items-start justify-between gap-2 rounded-2xl border border-amber-600/35 bg-amber-50/90 px-3 py-2 text-xs text-amber-950"
        >
          <span className="flex min-w-0 items-start gap-1.5">
            <AlertCircle className="mt-0.5 size-3.5 shrink-0 text-amber-700" aria-hidden="true" />
            <span className="min-w-0 wrap-anywhere">{unknownOp.text}</span>
          </span>
          <Button
            type="button"
            variant="ghost"
            size="icon-xs"
            aria-label="关闭提示"
            onClick={() => setUnknownOp(null)}
          >
            <X className="size-3.5" />
          </Button>
        </div>
      )}
      {remoteClaudeBlocked && (
        <div
          id="remoteClaudeGuardBanner"
          data-remote-claude-blocked="true"
          role="alert"
          className="flex min-w-0 flex-wrap items-center justify-between gap-2 rounded-2xl border border-destructive/30 bg-destructive/8 px-3 py-2 text-xs text-destructive"
        >
          <span className="flex min-w-0 items-center gap-1.5">
            <AlertCircle className="size-3.5 shrink-0" aria-hidden="true" />
            <span className="min-w-0 wrap-anywhere">{remoteClaudeBlockedReason}</span>
          </span>
          <div className="flex shrink-0 items-center gap-1.5">
            {claudeAvailable && (
              <Button
                type="button"
                id="restoreClaudeForRemote"
                variant="outline"
                size="xs"
                className="h-7 rounded-lg text-xs"
                onClick={() => setSelection(selectionFor(catalog, 'claude'))}
              >
                重新选择 Claude
              </Button>
            )}
            <Button
              type="button"
              id="switchToLocalForRemote"
              variant="outline"
              size="xs"
              className="h-7 rounded-lg text-xs"
              onClick={() => setControlDraft(defaultControlDraft())}
            >
              切回单机派单
            </Button>
          </div>
        </div>
      )}
      {strictNoFiles && (attachments.length > 0 || hasLeadingMention) && (
        <div
          id="remoteStrictGuardBanner"
          role="alert"
          className="flex min-w-0 flex-wrap items-center justify-between gap-2 rounded-2xl border border-destructive/30 bg-destructive/8 px-3 py-2 text-xs text-destructive"
        >
          <span className="flex min-w-0 items-center gap-1.5">
            <AlertCircle className="size-3.5 shrink-0" aria-hidden="true" />
            <span className="min-w-0 wrap-anywhere">
              {attachments.length > 0
                ? '跨设备严格远程模式不支持上传本机附件，请先清空附件。'
                : '跨设备控制模式不支持句首 @设备 直达派单，请删除 @提及或切回单机模式。'}
            </span>
          </span>
          <div className="flex shrink-0 items-center gap-1.5">
            {attachments.length > 0 && (
              <Button
                type="button"
                variant="outline"
                size="xs"
                className="h-7 rounded-lg text-xs"
                onClick={() => setAttachments([])}
              >
                清空附件
              </Button>
            )}
            {hasLeadingMention && !bound && !boundChild && (
              <Button
                type="button"
                id="switchToLocalForMention"
                variant="outline"
                size="xs"
                className="h-7 rounded-lg text-xs"
                onClick={() => setControlDraft(defaultControlDraft())}
              >
                切回单机派单
              </Button>
            )}
          </div>
        </div>
      )}
      {!strictNoFiles && (
        <MentionBar
          mentions={mentions}
          mode={direct ? 'direct' : 'reference'}
          currentDevice={currentDevice}
          target={target}
          error={blockReason || undefined}
          notice={barNotice || undefined}
          presets={directPresets}
          selection={direct ? activeSelection : undefined}
          disabled={waiting}
          onModeChange={setMentionMode}
          onApplyPreset={applyPreset}
        />
      )}
      {!isCommand && (
        <QuotaStrip
          deviceName={direct ? directTarget : target}
          deviceLabel={direct ? directLabel : currentDevice?.alias || target}
          agent={direct ? agent : agent || job?.agent || ''}
          online={direct ? directOnline : fleet.connected && !!currentDevice?.online}
          direct={direct}
          condensed={compactComposer || !wide}
        />
      )}
      <div ref={composerRef} className="relative min-w-0">
        {menuOpen && menuQuery && (
          <MentionMenu
            query={menuQuery}
            items={menuItems}
            activeId={activeItem?.id}
            catalogLoaded={menuQuery.device ? menuCatalog !== undefined : true}
            menuRef={menuRef}
            onActiveChange={setPickedId}
            onPick={pickMention}
          />
        )}
        <InputGroup className="rounded-[22px] border-border/85 bg-card shadow-[0_2px_12px_-4px_rgba(0,0,0,0.08)] transition-shadow focus-within:border-foreground/30 focus-within:shadow-[0_4px_20px_-6px_rgba(0,0,0,0.12)] sm:rounded-2xl">
          <InputGroupAddon
            id="chips"
            align="block-start"
            className="min-w-0 flex-wrap gap-1.5 empty:hidden"
          >
            {attachments.map((f, i) => (
              <Button
                type="button"
                key={i}
                variant="secondary"
                size="sm"
                className="max-w-full rounded-full text-xs"
                title={f.name}
                aria-label={'移除附件 ' + f.name}
                disabled={waiting}
                onClick={() => setAttachments(attachments.filter((_, j) => i !== j))}
              >
                <span className="truncate">{f.name}</span>
                <X aria-hidden="true" />
              </Button>
            ))}
            {progress && (
              <span id="attachState" className="text-xs tabular-nums" role="status">
                {progress}
              </span>
            )}
          </InputGroupAddon>
          <InputGroupTextarea
            ref={textareaRef}
            id="prompt"
            className={
              compactComposer
                ? 'max-h-[20dvh] min-h-10 resize-none px-3.5 pt-2.5 pb-1 text-base leading-snug sm:min-h-11 sm:px-4 sm:pt-3'
                : 'max-h-[26dvh] min-h-20 resize-none px-4 pt-3.5 pb-1 text-base leading-relaxed [@media(max-height:680px)]:min-h-14'
            }
            rows={compactComposer ? 2 : 3}
            aria-label="任务内容"
            aria-expanded={menuOpen || undefined}
            aria-controls={menuOpen ? 'mentionMenu' : undefined}
            aria-activedescendant={menuOpen ? activeItem?.id : undefined}
            aria-autocomplete={menuOpen ? 'list' : undefined}
            required
            readOnly={waiting}
            value={prompt}
            onFocus={(e) => {
              setFocused(true);
              setCursor(e.currentTarget.selectionStart ?? prompt.length);
            }}
            onBlur={(e) => {
              const next = e.relatedTarget as Node | null;
              if (next && !menuRef.current?.contains(next)) setFocused(false);
            }}
            onClick={(e) => {
              setFocused(true);
              setCursor(e.currentTarget.selectionStart ?? prompt.length);
            }}
            onSelect={(e) => setCursor(e.currentTarget.selectionStart ?? prompt.length)}
            onCompositionStart={() => {
              composingRef.current = true;
            }}
            onCompositionEnd={(e) => {
              composingRef.current = false;
              setCursor(e.currentTarget.selectionStart ?? e.currentTarget.value.length);
            }}
            onChange={(e) => {
              const nextValue = e.target.value;
              const nextPos = e.target.selectionStart ?? nextValue.length;
              setPickedId(null);
              setPrompt(nextValue);
              setCursor(nextPos);
              setFocused(true);
              if (dismissed) {
                const nextQuery = mentionQuery(nextValue, nextPos, fleet.devices);
                if (
                  !nextQuery ||
                  nextQuery.start !== dismissed.start ||
                  nextQuery.kind !== dismissed.kind
                ) {
                  setDismissed(null);
                }
              }
            }}
            onKeyDown={(e) => {
              if (!menuOpen || !menuQuery) return;
              if (e.nativeEvent.isComposing || composingRef.current || e.keyCode === 229) return;
              if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
                if (!enabledItems.length) return;
                e.preventDefault();
                const pos = activeItem
                  ? enabledItems.findIndex((item) => item.id === activeItem.id)
                  : -1;
                const nextPos =
                  e.key === 'ArrowDown'
                    ? (pos + 1) % enabledItems.length
                    : (pos - 1 + enabledItems.length) % enabledItems.length;
                setPickedId(enabledItems[nextPos].id);
                return;
              }
              if (e.key === 'Enter' && !e.shiftKey && !e.metaKey && !e.ctrlKey && !e.altKey) {
                if (!activeItem) return;
                e.preventDefault();
                pickMention(activeItem.token);
                return;
              }
              if (e.key === 'Escape') {
                e.preventDefault();
                e.stopPropagation();
                setDismissed({ start: menuQuery.start, kind: menuQuery.kind });
              }
            }}
            onPaste={(e) => {
              if (e.clipboardData.files.length) {
                e.preventDefault();
                add(e.clipboardData.files);
              }
            }}
            placeholder={
              continuingNative && nativeConv
                ? `在 ${harnessName(nativeConv.source)} 原生会话中继续对话…`
                : boundChild
                  ? boundChildRevoked
                    ? boundChildRevocation.pending
                      ? '绑定撤销尚未确认，已暂停发送新指令…'
                      : '绑定已解除，无法继续发送新指令…'
                    : boundChildCanResume
                      ? '继续该绑定子任务（沿用原权限与绑定，不支持本机附件）…'
                      : boundChildCanSteer
                        ? '向该绑定子任务追加指令（不支持本机附件）…'
                        : '请在调度机主任务的联动面板中管理此绑定子任务…'
                  : remoteControlActive
                    ? !job
                      ? `向 ${remoteTargetDevice?.alias || remoteTargetName} 发送跨设备任务（严格远程，不支持本机附件）…`
                      : done
                        ? '继续当前跨设备对话…'
                        : '向当前跨设备任务补充要求…'
                    : !job
                      ? '描述任务，输入 @ 提及设备，或粘贴截图…'
                      : done
                        ? '继续上一轮对话…'
                        : '补充要求，或粘贴一张截图…'
            }
          />
          <InputGroupAddon
            align="block-end"
            className={cn(
              'min-w-0 gap-1 text-foreground sm:gap-2',
              compactComposer
                ? 'px-2 py-1 pb-2 sm:px-3 sm:py-1.5 sm:pb-2.5'
                : 'px-2.5 pt-1 pb-2.5 sm:px-3.5 sm:pb-3',
            )}
          >
            <FilePicker
              id="attachments"
              multiple
              size="icon-lg"
              variant="ghost"
              className="rounded-full text-muted-foreground hover:bg-muted hover:text-foreground"
              title={strictNoFiles ? '跨设备严格远程模式不支持上传本机附件' : '添加附件'}
              aria-label={strictNoFiles ? '跨设备严格远程模式不支持上传本机附件' : '添加附件'}
              disabled={waiting || isCommand || strictNoFiles}
              onChange={(e) => {
                add(e.target.files);
                e.target.value = '';
              }}
            >
              <Plus className="size-[20px]" aria-hidden="true" />
            </FilePicker>
            {remoteControlActive ? (
              <span
                data-strict-remote-pill="true"
                className="inline-flex h-8 shrink-0 items-center gap-1 rounded-full border border-border/80 bg-secondary/70 px-2.5 text-xs font-medium text-accent-foreground"
                title={
                  catalog?.agents?.claude?.permission_prompt
                    ? '严格远程模式 · 调度机调用工具时可能需确认'
                    : '严格远程模式 · 权限由目标机绑定控制'
                }
              >
                <Lock className="size-3.5 shrink-0" aria-hidden="true" />
                <span className="hidden sm:inline">
                  {catalog?.agents?.claude?.permission_prompt ? '严格远程 · 调度机需确认' : '严格远程'}
                </span>
              </span>
            ) : boundChild ? (
              <span
                data-bound-child-pill="true"
                className="inline-flex h-8 shrink-0 items-center gap-1 rounded-full border border-border/80 bg-secondary/70 px-2.5 text-xs font-medium text-accent-foreground"
                title="跨设备绑定子任务 · 沿用原权限与绑定"
              >
                <Lock className="size-3.5 shrink-0" aria-hidden="true" />
                <span className="hidden sm:inline">
                  {job?.review || job?.permission === 'read-only'
                    ? '绑定只读'
                    : `绑定 · ${job?.permission || '原权限'}`}
                </span>
              </span>
            ) : (
              !isCommand &&
              entry && (
                <PermissionPicker
                  key={`${direct ? directTarget : target}:${agent}`}
                  agent={agent}
                  modes={modes}
                  value={direct ? permission : job && !done ? job.permission : permission}
                  disabled={locked}
                  onChange={(value) => {
                    if (modes.includes(value))
                      updateSelection({ ...activeSelection, permission: value });
                  }}
                />
              )
            )}
            <div id="settings" className="@container flex min-w-0 flex-1 items-center justify-end">
              {isCommand ? (
                <span className="inline-flex h-8 min-w-0 max-w-full items-center gap-1.5 rounded-full border border-border/80 bg-muted/75 px-3 text-xs font-medium text-accent-foreground">
                  <span className="truncate font-mono">:{first.command}</span>
                  <span className="shrink-0 text-muted-foreground">无需选模型</span>
                </span>
              ) : (
                <div className="inline-flex min-w-0 max-w-full items-center gap-0.5 rounded-lg bg-muted p-0.5">
                  <HarnessSelect
                    agent={agent}
                    agents={agents}
                    catalog={activeCatalog?.agents}
                    disabled={harnessLocked}
                    onChange={(value) => {
                      updateSelection(selectionFor(activeCatalog, value));
                    }}
                  />
                  <span aria-hidden="true" className="mx-0.5 h-4 w-px shrink-0 bg-border/90" />
                  <ModelPicker
                    agent={agent}
                    model={model}
                    models={entry?.models ?? []}
                    modelNames={entry?.model_names}
                    effort={effort}
                    levels={values}
                    speed={speed}
                    speeds={speeds}
                    swarm={activeSelection.swarm}
                    supportsSwarm={supportsSwarm}
                    modelEfforts={entry?.model_efforts}
                    modelSpeeds={entry?.model_speeds}
                    sourceLabel={sourceLabel}
                    warning={warning}
                    notes={notes}
                    disabled={locked || !entry || boundChild}
                    onModelChange={(nextModel) =>
                      updateSelection(
                        selectionFor(activeCatalog, agent, {
                          model: nextModel,
                          permission,
                          ...(supportsSwarm ? { swarm: Boolean(activeSelection.swarm) } : {}),
                        }),
                      )
                    }
                    onEffortChange={(value) => updateSelection({ ...activeSelection, effort: value })}
                    onSpeedChange={(speed) => updateSelection({ ...activeSelection, speed })}
                    onSwarmChange={(swarm) => updateSelection({ ...activeSelection, swarm })}
                  />
                </div>
              )}
            </div>
            <Button
              type="submit"
              id="delegate"
              size="icon-lg"
              className={cn('rounded-full', !compactComposer && 'sm:size-9')}
              disabled={!enabled}
              aria-label={action}
              title={action}
            >
              {waiting ? (
                <LoaderCircle className="size-4.5 motion-safe:animate-spin" aria-hidden="true" />
              ) : (
                <ArrowUp className="size-4.5" strokeWidth={2.5} aria-hidden="true" />
              )}
            </Button>
          </InputGroupAddon>
        </InputGroup>
      </div>
      {!bound && remoteControlActive && !remoteClaudeBlocked && (
        <ModeConfirmDialog
          key={`${controlDraft.target}\0${remoteTargetCatalog?.control_v1?.system_user ?? ''}`}
          open={confirmOpen}
          onOpenChange={setConfirmOpen}
          draft={controlDraft}
          prompt={prompt}
          targetDevice={remoteTargetDevice}
          targetCatalog={remoteTargetCatalog}
          onConfirm={() => {
            setConfirmOpen(false);
            void runControlledSubmit();
          }}
        />
      )}
    </form>
  );
}
