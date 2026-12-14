import { useEffect, useState } from 'react';
import { ArrowUp, LoaderCircle, Plus, X } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { InputGroup, InputGroupAddon, InputGroupTextarea } from '@/components/ui/input-group';
import { Label } from '@/components/ui/label';
import { cn } from '@/lib/utils';
import { MAX_FILE } from '../../packages/protocol/index.js';
import { effortLevels, isModelId } from '../../packages/protocol/jobs.js';
import { selectionFor, type Selection } from './agentSelection';
import { Choice } from './Choice';
import { FilePicker } from './FilePicker';
import { HarnessSelect } from './HarnessSelect';
import { ModelPicker } from './ModelPicker';
import { PermissionPicker } from './PermissionPicker';
import { live, message, type Attachment, type Catalog, type Job, type Session } from './types';

const sources: Record<string, string> = {
  'app-server': 'Codex 可用模型',
  installed: '本机已安装',
  aliases: '模型别名',
  environment: '本机设置',
  catalog: '客户端目录',
  acp: 'Antigravity · ACP',
  unavailable: '未获取到模型目录',
};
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
type Props = {
  session: Session;
  hidden: boolean;
  catalog?: Catalog;
  job?: Job;
  selection?: Selection;
  setSelection: (s: Selection) => void;
  attachments: Attachment[];
  setAttachments: (files: Attachment[]) => void;
  prompt: string;
  setPrompt: (value: string) => void;
  guard: () => () => boolean;
  select: (next: Job) => void;
  clearDraft: () => void;
};
type Ack = { accepted: boolean; id: string; turn_id: string; delivery: string };

export function AgentForm({
  session,
  hidden,
  catalog,
  job,
  selection = selectionFor(catalog),
  setSelection,
  attachments,
  setAttachments,
  prompt,
  setPrompt,
  guard,
  select,
  clearDraft,
}: Props) {
  const { remote, target, available, toast } = session;
  const [waiting, setWaiting] = useState(false);
  const [progress, setProgress] = useState('');
  const [chosenPriority, setPriority] = useState('next');
  const { agent, permission } = selection;
  const model = selection.model.trim();
  const entry = catalog?.agents[agent];
  const modes = entry?.permission_modes ?? [];
  const permissionReady = modes.length ? !!permission && modes.includes(permission) : agent !== 'codex';
  const missingInstall = agent === 'ollama' && !entry?.models.includes(model);
  const validModel = isModelId(model) && !missingInstall;
  const values = entry && validModel ? effortLevels(agent, entry, model) : [];
  const effort = values.includes(selection.effort) ? selection.effort : '';
  const sourceLabel = sources[entry?.source || ''];
  const warning =
    model && !validModel
      ? missingInstall
        ? '请选择已安装的 Ollama 模型'
        : '请填写具体的模型 ID'
      : selection.effort && !effort
        ? '当前模型不支持此前的强度'
        : '';
  const notes = [entry?.supports_steer ? '支持运行中追加指令' : entry?.streaming && '支持实时流式输出']
    .filter(Boolean)
    .join(' · ');

  const done = job?.state === 'done';
  const steer = job?.kind === 'agent' && job.state === 'running' && !!job.can_steer && !!job.turn_id;
  const locked = waiting || (!!job && !done);
  const hint = job?.approval_id ? '' : job ? steerHint(job, available, steer) : '';
  const choices =
    steer && job.agent === 'claude'
      ? priorities.filter(([key]) => job.steer_priorities?.includes(key))
      : [];
  const [priority, , priorityHint] = choices.find(([key]) => key === chosenPriority) ?? choices[0] ?? [];
  useEffect(() => setPriority('next'), [job?.id, job?.turn_id]);
  const valid =
    !!entry &&
    permissionReady &&
    validModel &&
    (!values.length || !!effort) &&
    (!job || (done && job.agent === agent));
  const enabled = available && !waiting && (steer || valid);
  const agents = Object.keys(catalog?.agents ?? {});
  const action = !job ? '派发任务' : done ? '继续对话' : '追加指令';

  function add(files: FileList | null) {
    if (waiting || !files) return;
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
  async function submit() {
    if (!enabled) return;
    if (!prompt.trim()) return toast('请输入任务内容');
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
          message: prompt,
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
      } else {
        const started = await remote.peer<Job>(target, 'agent.start', {
          agent,
          model,
          effort,
          permission,
          prompt,
          files: ids,
          parent: job?.id || null,
        });
        if (current()) select(started);
      }
    } catch (error) {
      toast(message(error));
    } finally {
      setWaiting(false);
      setProgress('');
    }
  }

  return (
    <form
      id="agentForm"
      className="grid min-w-0 grid-cols-1 gap-3 [@media(max-height:680px)]:gap-2"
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
      <InputGroup className="rounded-3xl">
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
              className="max-w-full text-xs"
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
          id="prompt"
          className="max-h-[24dvh] min-h-16 resize-none px-4 pt-3 text-base leading-relaxed [@media(max-height:680px)]:h-16"
          rows={3}
          aria-label="任务内容"
          required
          readOnly={waiting}
          value={prompt}
          onChange={(e) => setPrompt(e.target.value)}
          onPaste={(e) => {
            if (e.clipboardData.files.length) {
              e.preventDefault();
              add(e.clipboardData.files);
            }
          }}
          placeholder={
            !job ? '描述任务，或粘贴一张截图…' : done ? '继续上一轮对话…' : '补充要求，或粘贴一张截图…'
          }
        />
        <InputGroupAddon
          align="block-end"
          className="min-w-0 gap-1 px-2 pb-2 text-foreground sm:gap-2 sm:px-3 sm:pb-3"
        >
          <FilePicker
            id="attachments"
            multiple
            size="icon-lg"
            variant="ghost"
            title="添加附件"
            aria-label="添加附件"
            className="rounded-full"
            disabled={waiting}
            onChange={(e) => {
              add(e.target.files);
              e.target.value = '';
            }}
          >
            <Plus className="size-[22px]" aria-hidden="true" />
          </FilePicker>
          {entry && (
            <PermissionPicker
              key={agent}
              agent={agent}
              modes={modes}
              value={job && !done ? job.permission : permission}
              disabled={locked}
              onChange={(value) => {
                if (modes.includes(value)) setSelection({ ...selection, permission: value });
              }}
            />
          )}
          <div id="settings" className="@container flex min-w-0 flex-1 items-center justify-end">
            <div className="inline-flex min-w-0 max-w-full items-center gap-0.5 rounded-full border border-border/80 bg-muted/75 p-0.5 transition-colors hover:border-input">
              <HarnessSelect
                agent={agent}
                agents={agents}
                catalog={catalog?.agents}
                disabled={locked}
                onChange={(value) => setSelection(selectionFor(catalog, value))}
              />
              <span aria-hidden="true" className="mx-0.5 h-4 w-px shrink-0 bg-border/90" />
              <ModelPicker
                agent={agent}
                model={model}
                models={entry?.models ?? []}
                modelNames={entry?.model_names}
                effort={effort}
                levels={values}
                modelEfforts={entry?.model_efforts}
                sourceLabel={sourceLabel}
                warning={warning}
                notes={notes}
                disabled={locked || !entry}
                onModelChange={(model) =>
                  setSelection(selectionFor(catalog, agent, { model, permission }))
                }
                onEffortChange={(value) => setSelection({ ...selection, effort: value })}
              />
            </div>
          </div>
          <Button
            type="submit"
            id="delegate"
            size="icon-lg"
            className="rounded-full sm:size-10"
            disabled={!enabled}
            aria-label={action}
            title={action}
          >
            {waiting ? (
              <LoaderCircle className="motion-safe:animate-spin" aria-hidden="true" />
            ) : (
              <ArrowUp className="size-5" strokeWidth={2.5} aria-hidden="true" />
            )}
          </Button>
        </InputGroupAddon>
      </InputGroup>
    </form>
  );
}
