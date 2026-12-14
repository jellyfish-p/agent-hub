import { useEffect, useRef, useState } from 'react';
import { ArrowUp, LoaderCircle, Paperclip, X } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { InputGroup, InputGroupAddon, InputGroupTextarea } from '@/components/ui/input-group';
import { Label } from '@/components/ui/label';
import { cn } from '@/lib/utils';
import { MAX_FILE } from '../../packages/protocol/index.js';
import { Choice } from './Choice';
import { FilePicker } from './FilePicker';
import {
  live,
  message,
  type Agent,
  type Attachment,
  type Catalog,
  type Job,
  type Session,
} from './types';

const customValue = '@@custom@@';
const effortNames: Record<string, string> = {
  none: '无',
  minimal: '最低',
  low: '低',
  medium: '中',
  high: '高',
  xhigh: '很高',
  max: '极高',
  ultra: '超高',
  on: '开启',
  off: '关闭',
};
const sources: Record<string, string> = {
  bundled: '内置目录 · 以账号权限为准',
  installed: '本机已安装',
  aliases: '模型别名',
  environment: '本机设置',
  catalog: '客户端目录',
  acp: 'Antigravity · ACP',
  default: '使用客户端配置',
};
const priorities = [
  ['next', '尽快', '当前工具运行结束后尽快处理'],
  ['now', '立即', '优先处理，可能中断当前工作'],
  ['later', '下一轮', '本轮结束后再处理'],
];

export type Selection = { agent: string; model: string; effort: string; custom: boolean };
export function selectionFor(
  catalog?: Catalog,
  agent = Object.keys(catalog?.agents ?? {})[0] ?? '',
  saved?: Job,
): Selection {
  const entry = catalog?.agents[agent];
  const names = entry?.models || [];
  const model = saved
    ? saved.model || ''
    : entry?.default_model || (agent === 'ollama' ? names[0] : '') || '';
  return {
    agent,
    model,
    custom: !!model && !names.includes(model),
    effort: saved ? saved.effort || '' : preset(entry, model),
  };
}
function preset(entry: Agent | undefined, model: string) {
  return model === (entry?.default_model ?? '') ? (entry?.default_effort ?? '') : '';
}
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
  const input = useRef<HTMLInputElement>(null);
  const { agent, custom } = selection;
  const model = selection.model.trim();
  const entry = catalog?.agents[agent];
  const needsModel = !model && (agent === 'opencode' || agent === 'ollama');
  const values = needsModel ? [] : (entry?.model_efforts?.[model] ?? entry?.efforts ?? []);
  const effort = values.includes(selection.effort) ? selection.effort : '';
  const recommended = entry?.model_defaults?.[model];
  const notes = [
    sources[entry?.source || ''],
    entry?.supports_steer ? '可追加指令' : entry?.streaming && '实时输出',
    recommended && values.includes(recommended) && '目录建议 ' + recommended,
    selection.effort && !effort && '当前模型不支持此前的强度',
  ]
    .filter(Boolean)
    .join(' · ');

  const done = job?.state === 'done';
  const steer = job?.kind === 'agent' && job.state === 'running' && !!job.can_steer && !!job.turn_id;
  const locked = waiting || (!!job && !done);
  const hint = job ? steerHint(job, available, steer) : '';
  const choices =
    steer && job.agent === 'claude'
      ? priorities.filter(([key]) => job.steer_priorities?.includes(key))
      : [];
  const [priority, , priorityHint] = choices.find(([key]) => key === chosenPriority) ?? choices[0] ?? [];
  useEffect(() => setPriority('next'), [job?.id, job?.turn_id]);
  const valid =
    !!entry && (!(custom || agent === 'ollama') || !!model) && (!job || (done && job.agent === agent));
  const enabled = available && !waiting && (steer || valid);
  const agents = Object.keys(catalog?.agents ?? {});
  const models = (entry?.models ?? []).map((value) => ({ value, label: value }));
  if (agent !== 'ollama') models.unshift({ value: '', label: '客户端默认' });
  if (entry) models.push({ value: customValue, label: '手动输入 ID' });

  function changeModel(model: string, custom: boolean) {
    setSelection({ agent, model, custom, effort: preset(entry, model.trim()) });
  }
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
        id="settings"
        className="grid grid-cols-[minmax(0,2fr)_minmax(0,3fr)] items-end gap-2 sm:grid-cols-[minmax(0,1fr)_minmax(0,2fr)_minmax(0,1.15fr)] sm:gap-x-3"
        hidden={!!job && !done}
      >
        <div className="grid min-w-0 gap-1.5">
          <Label htmlFor="agent" className="text-xs text-muted-foreground">
            客户端
          </Label>
          <Choice
            id="agent"
            label="客户端"
            value={agent}
            disabled={locked || !agents.length}
            options={agents.map((value) => ({ value, label: value }))}
            placeholder="无可用代理"
            onValueChange={(value) => setSelection(selectionFor(catalog, value))}
          />
        </div>
        <div className="grid min-w-0 gap-1.5">
          <Label htmlFor="model" className="text-xs text-muted-foreground">
            模型
          </Label>
          <Choice
            id="model"
            label="模型"
            value={custom ? customValue : model}
            options={models}
            placeholder="请选择模型"
            disabled={locked || !entry}
            onValueChange={(value) =>
              value === customValue ? changeModel('', true) : changeModel(value, false)
            }
            onCloseAutoFocus={(event) => {
              if (input.current && !input.current.disabled) {
                event.preventDefault();
                input.current.focus();
              }
            }}
          />
        </div>
        <div className="grid min-w-0 gap-1.5">
          <Label htmlFor="effort" className="text-xs text-muted-foreground">
            思考强度
          </Label>
          <Choice
            id="effort"
            label="思考强度"
            disabled={locked || !values.length}
            value={effort}
            options={[
              { value: '', label: needsModel ? '请先选模型' : values.length ? '客户端默认' : '不可调' },
              ...values.map((value) => ({
                value,
                label: Object.hasOwn(effortNames, value) ? effortNames[value] + ' · ' + value : value,
              })),
            ]}
            onValueChange={(value) => setSelection({ ...selection, effort: value })}
          />
        </div>
        <Input
          id="customModel"
          className="col-span-full"
          ref={input}
          aria-label="自定义模型 ID"
          placeholder="输入模型 ID"
          maxLength={128}
          autoComplete="off"
          autoCapitalize="off"
          spellCheck={false}
          hidden={!custom}
          disabled={locked || !custom}
          required={custom}
          value={custom ? selection.model : ''}
          onChange={(e) => changeModel(e.target.value, true)}
        />
        <small
          id="source"
          className="col-span-full text-xs leading-relaxed text-muted-foreground empty:hidden max-sm:col-start-2 max-sm:row-start-2 max-sm:text-balance max-sm:wrap-anywhere"
          aria-live="polite"
        >
          {notes}
        </small>
      </div>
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
      <InputGroup className="rounded-2xl">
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
        </InputGroupAddon>
        <InputGroupTextarea
          id="prompt"
          className="max-h-[24dvh] min-h-16 resize-y text-base leading-relaxed [@media(max-height:680px)]:h-16"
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
        <InputGroupAddon align="block-end" className="gap-1.5 sm:gap-2">
          <FilePicker
            id="attachments"
            multiple
            size="lg"
            variant="outline"
            disabled={waiting}
            onChange={(e) => {
              add(e.target.files);
              e.target.value = '';
            }}
          >
            <Paperclip aria-hidden="true" />
            附件
          </FilePicker>
          <span id="attachState" className="text-xs tabular-nums" role="status">
            {progress}
          </span>
          <Button type="submit" id="delegate" size="lg" className="ml-auto" disabled={!enabled}>
            {!job ? '派发任务' : done ? '继续对话' : '追加指令'}
            {waiting ? (
              <LoaderCircle className="motion-safe:animate-spin" aria-hidden="true" />
            ) : (
              <ArrowUp aria-hidden="true" />
            )}
          </Button>
        </InputGroupAddon>
      </InputGroup>
    </form>
  );
}
