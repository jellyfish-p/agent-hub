import { useEffect, useRef, useState } from 'react';
import {
  ArrowLeft,
  ArrowUp,
  BookmarkPlus,
  Check,
  FolderUp,
  LoaderCircle,
  Paperclip,
  RefreshCw,
  ShieldAlert,
  X,
} from 'lucide-react';
import { toast } from 'sonner';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { InputGroup, InputGroupAddon, InputGroupTextarea } from '@/components/ui/input-group';
import { cn } from '@/lib/utils';
import { selectionFor, selectionDetails, refreshSelection, type Selection } from './agentSelection';
import { useFleet, type Preset } from './fleet';
import { HarnessSelect } from './HarnessSelect';
import { harnessName } from './harnesses';
import { ModelPicker } from './ModelPicker';
import { PermissionPicker } from './PermissionPicker';
import { QuotaStrip } from './QuotaStrip';
import { message, samePreset, settingsText, type Attachment, type Device } from './types';

const MAX_FILES = 8;

type Props = {
  dest: Device;
  backLabel: string;
  onBack: () => void;
  contextBanner?: string;
  initialPrompt?: string;
  onPromptChange?: (value: string) => void;
  initialAttachments?: Attachment[];
  initialOutbox?: string[];
  outboxSource?: string;
  onDispatched: () => void;
};

export function QuickDraft({
  dest,
  backLabel,
  onBack,
  contextBanner,
  initialPrompt = '',
  onPromptChange,
  initialAttachments = [],
  initialOutbox = [],
  outboxSource,
  onDispatched,
}: Props) {
  const { devices, remote, connected, catalog, status, presets, savePreset, removePreset, dispatch } =
    useFleet();

  const targetCatalog = catalog(dest.name);
  const targetStatus = status(dest.name);
  const devicePresets = presets(dest.name);
  const [selection, setSelection] = useState<Selection>();
  const [prompt, setPrompt] = useState(initialPrompt);
  const [attachments, setAttachments] = useState<Attachment[]>(initialAttachments);
  const [outbox, setOutbox] = useState<string[]>(initialOutbox);
  const [busy, setBusy] = useState(false);

  const [savingPreset, setSavingPreset] = useState(false);
  const [presetLabel, setPresetLabel] = useState('');

  const [outboxOpen, setOutboxOpen] = useState(false);
  const [outboxLoading, setOutboxLoading] = useState(false);
  const [outboxItems, setOutboxItems] = useState<string[] | null>(null);
  const [outboxError, setOutboxError] = useState('');

  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const presetInputRef = useRef<HTMLInputElement>(null);
  const generation = useRef(0);

  useEffect(
    () => () => {
      generation.current++;
    },
    [],
  );

  useEffect(() => {
    textareaRef.current?.focus();
  }, []);

  useEffect(() => {
    if (savingPreset) presetInputRef.current?.focus();
  }, [savingPreset]);

  const activeSelection = targetCatalog ? refreshSelection(targetCatalog, selection) : selectionFor();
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
    ready: valid,
  } = selectionDetails(targetCatalog, activeSelection);
  const supportsSwarm = agent === 'agy' && !!entry?.supports_swarm;
  const agents = Object.keys(targetCatalog?.agents ?? {});
  const online = connected && dest.online;
  const canSavePreset = !!entry && validModel && (!values.length || !!effort) && !busy;
  const canSubmit = online && !!targetCatalog && valid && !!prompt.trim() && !busy;
  const project = targetCatalog?.project || targetStatus?.project || '';
  const sourceOnline =
    !outboxSource || (connected && devices.some((d) => d.name === outboxSource && d.online));

  function updatePrompt(next: string) {
    setPrompt(next);
    onPromptChange?.(next);
  }

  function applyPreset(preset: Preset) {
    setSelection(selectionFor(targetCatalog, preset.agent, preset));
  }

  function handleSavePreset() {
    const label = presetLabel.trim();
    if (!label) return toast.error('请输入快捷组合名称');
    if (!canSavePreset) return;
    savePreset(dest.name, label, {
      agent,
      model,
      effort,
      speed,
      ...(supportsSwarm ? { swarm: Boolean(activeSelection.swarm) } : {}),
    });
    setPresetLabel('');
    setSavingPreset(false);
  }

  async function loadOutbox() {
    if (!outboxSource || !sourceOnline || outboxLoading) return;
    const version = generation.current;
    setOutboxLoading(true);
    setOutboxError('');
    try {
      const result = await remote.peer<{ outbox: { name: string }[] }>(outboxSource, 'file.list');
      if (generation.current !== version) return;
      setOutboxItems((result.outbox ?? []).map((item) => item.name));
    } catch (error) {
      if (generation.current !== version) return;
      const text = message(error);
      setOutboxError(text);
      toast.error(text);
    } finally {
      if (generation.current === version) setOutboxLoading(false);
    }
  }

  function toggleOutboxPicker() {
    const next = !outboxOpen;
    setOutboxOpen(next);
    if (next && outboxItems === null) void loadOutbox();
  }

  function toggleOutboxFile(name: string) {
    if (outbox.includes(name)) {
      setOutbox(outbox.filter((item) => item !== name));
      return;
    }
    if (attachments.length + outbox.length >= MAX_FILES) {
      toast.error(`最多附带 ${MAX_FILES} 个文件`);
      return;
    }
    setOutbox([...outbox, name]);
  }

  async function handleSubmit() {
    if (busy) return;
    if (!online) return toast.error('目标设备离线，无法派发');
    if (!targetCatalog || !entry) return toast.error('目标设备目录尚未就绪');
    if (!permissionReady) return toast.error('请先选择权限模式');
    if (!valid) return toast.error(warning || '请检查模型和思考强度');
    if (!prompt.trim()) return toast.error('请输入任务内容');

    const version = generation.current;
    const current = () => generation.current === version;
    setBusy(true);
    try {
      await dispatch({
        target: dest.name,
        prompt,
        selection: { ...activeSelection, model, effort },
        ...(attachments.length ? { attachments } : {}),
        ...(outbox.length ? { outbox } : {}),
        current,
      });
      if (current()) onDispatched();
    } catch (error) {
      toast.error(message(error));
    } finally {
      if (current()) setBusy(false);
    }
  }

  const needsPermission = !!entry && modes.length > 0 && !permissionReady;
  const totalAttached = attachments.length + outbox.length;

  return (
    <div className="flex min-h-0 flex-1 flex-col overflow-hidden text-left">
      <div className="flex shrink-0 items-center gap-2 border-b border-border/80 bg-sidebar/55 px-3 py-2.5">
        <Button
          type="button"
          variant="ghost"
          size="sm"
          disabled={busy}
          onClick={onBack}
          className="h-8 shrink-0 px-2 text-muted-foreground hover:text-foreground"
        >
          <ArrowLeft className="size-4" aria-hidden="true" />
          <span className="max-[360px]:sr-only">{backLabel}</span>
        </Button>
        <div className="min-w-0 flex-1">
          <div className="flex min-w-0 items-center gap-1.5">
            <span
              aria-hidden="true"
              className={cn(
                'size-2 shrink-0 rounded-full',
                online ? 'bg-emerald-600' : 'bg-muted-foreground/45',
              )}
            />
            <span className="truncate text-sm font-semibold text-foreground">
              {dest.alias || dest.name}
            </span>
            {dest.alias && (
              <code className="max-w-28 shrink-0 truncate rounded bg-background/80 px-1.5 py-0.5 font-mono text-[11px] text-muted-foreground ring-1 ring-border/70">
                {dest.name}
              </code>
            )}
            {!online && (
              <Badge variant="secondary" className="h-5 px-1.5 text-[11px]">
                离线
              </Badge>
            )}
          </div>
          <p className="mt-0.5 truncate text-xs text-muted-foreground">
            {dest.os || '系统未知'}
            {!dest.alias && ` · ${dest.name}`}
            {project && ` · ${project}`}
          </p>
        </div>
      </div>

      <div className="min-h-0 flex-1 space-y-3 overflow-y-auto overscroll-contain p-3 sm:p-4">
        {contextBanner && (
          <div className="rounded-xl border border-border/80 bg-sidebar/55 px-3 py-2 text-xs leading-5 wrap-anywhere text-muted-foreground">
            {contextBanner}
          </div>
        )}

        <div className="space-y-2">
          <div className="flex flex-wrap items-center justify-between gap-1.5">
            <span className="text-xs font-medium text-muted-foreground">快捷组合</span>
            <Button
              type="button"
              size="xs"
              variant="ghost"
              disabled={!canSavePreset}
              onClick={() => setSavingPreset((open) => !open)}
              className="text-accent-foreground hover:bg-secondary/70 hover:text-accent-foreground"
            >
              <BookmarkPlus aria-hidden="true" />
              保存当前组合
            </Button>
          </div>

          {devicePresets.length > 0 && (
            <div className="flex flex-wrap items-center gap-1.5">
              {devicePresets.map((preset) => {
                const active = samePreset(activeSelection, preset);
                const tip = [harnessName(preset.agent), settingsText(preset, true)]
                  .filter(Boolean)
                  .join(' · ');
                return (
                  <div
                    key={preset.label}
                    className={cn(
                      'inline-flex max-w-full items-center rounded-full border text-xs transition-colors',
                      active
                        ? 'border-primary/35 bg-secondary text-foreground'
                        : 'border-border bg-background text-foreground/90 hover:bg-muted/70',
                    )}
                  >
                    <button
                      type="button"
                      disabled={busy || !targetCatalog}
                      title={tip}
                      onClick={() => applyPreset(preset)}
                      className="flex min-h-7 min-w-0 items-center gap-1.5 rounded-l-full py-1 pr-1.5 pl-2.5 text-left font-medium outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-50"
                    >
                      {active && (
                        <span className="size-1.5 shrink-0 rounded-full bg-accent-foreground" />
                      )}
                      <span className="truncate">{preset.label}</span>
                    </button>
                    <button
                      type="button"
                      disabled={busy}
                      aria-label={'删除快捷组合 ' + preset.label}
                      title="删除快捷组合"
                      onClick={(e) => {
                        e.stopPropagation();
                        removePreset(dest.name, preset.label);
                      }}
                      className="flex size-7 shrink-0 items-center justify-center rounded-r-full text-muted-foreground transition-colors outline-none hover:bg-destructive/10 hover:text-destructive focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-50"
                    >
                      <X className="size-3" aria-hidden="true" />
                    </button>
                  </div>
                );
              })}
            </div>
          )}

          {savingPreset && (
            <div className="flex flex-wrap items-center gap-1.5 rounded-xl border border-border bg-muted/40 p-2">
              <Input
                ref={presetInputRef}
                aria-label="快捷组合名称"
                placeholder="输入组合名称，如 代码审查…"
                maxLength={32}
                value={presetLabel}
                onChange={(e) => setPresetLabel(e.target.value)}
                onKeyDown={(e) => {
                  if (e.nativeEvent.isComposing || e.keyCode === 229 || e.key === 'Process') return;
                  if (e.key === 'Escape') {
                    e.stopPropagation();
                    setSavingPreset(false);
                    return;
                  }
                  if (e.key === 'Enter') {
                    e.preventDefault();
                    e.stopPropagation();
                    handleSavePreset();
                  }
                }}
                className="h-8 min-w-36 flex-1 bg-background text-xs"
              />
              <Button
                type="button"
                size="sm"
                disabled={!presetLabel.trim() || !canSavePreset}
                onClick={handleSavePreset}
              >
                保存
              </Button>
              <Button
                type="button"
                size="sm"
                variant="ghost"
                onClick={() => {
                  setSavingPreset(false);
                  setPresetLabel('');
                }}
              >
                取消
              </Button>
            </div>
          )}
        </div>

        {outboxSource && (
          <div className="space-y-2">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <Button
                type="button"
                size="sm"
                variant="outline"
                disabled={busy || !sourceOnline}
                aria-expanded={outboxOpen}
                onClick={toggleOutboxPicker}
                className="h-8 bg-background text-xs"
              >
                <FolderUp className="size-3.5 text-accent-foreground" aria-hidden="true" />
                附带发件箱文件
                {outbox.length > 0 && (
                  <span className="rounded-full bg-secondary px-1.5 py-0.5 text-[11px] leading-none font-semibold text-accent-foreground tabular-nums">
                    {outbox.length}
                  </span>
                )}
              </Button>
              {outboxOpen && (
                <Button
                  type="button"
                  size="xs"
                  variant="ghost"
                  disabled={outboxLoading || !sourceOnline}
                  onClick={() => void loadOutbox()}
                  className="text-muted-foreground"
                >
                  <RefreshCw
                    className={cn(outboxLoading && 'motion-safe:animate-spin')}
                    aria-hidden="true"
                  />
                  刷新
                </Button>
              )}
            </div>

            {outboxOpen && (
              <div className="rounded-xl border border-border/80 bg-muted/30 p-2">
                {outboxLoading ? (
                  <p className="flex items-center gap-2 px-1 py-2 text-xs text-muted-foreground">
                    <LoaderCircle className="size-3.5 motion-safe:animate-spin" aria-hidden="true" />
                    正在读取来源设备发件箱…
                  </p>
                ) : outboxError ? (
                  <p className="px-1 py-1 text-xs wrap-anywhere text-destructive">{outboxError}</p>
                ) : !outboxItems?.length ? (
                  <p className="px-1 py-1 text-xs text-muted-foreground">来源设备发件箱暂无文件</p>
                ) : (
                  <div className="max-h-32 space-y-1 overflow-y-auto overscroll-contain">
                    {outboxItems.map((name) => {
                      const picked = outbox.includes(name);
                      return (
                        <button
                          key={name}
                          type="button"
                          disabled={busy}
                          aria-pressed={picked}
                          onClick={() => toggleOutboxFile(name)}
                          className={cn(
                            'flex min-h-8 w-full items-center gap-2 rounded-lg px-2 py-1 text-left text-xs transition-colors outline-none focus-visible:ring-2 focus-visible:ring-ring',
                            picked
                              ? 'bg-secondary text-foreground font-medium'
                              : 'text-foreground/90 hover:bg-background/80',
                          )}
                        >
                          <span
                            aria-hidden="true"
                            className={cn(
                              'flex size-4 shrink-0 items-center justify-center rounded border',
                              picked
                                ? 'border-primary bg-primary text-highlight'
                                : 'border-input bg-background',
                            )}
                          >
                            {picked && <Check className="size-2.5" strokeWidth={3} />}
                          </span>
                          <span className="min-w-0 flex-1 truncate" title={name}>
                            {name}
                          </span>
                        </button>
                      );
                    })}
                  </div>
                )}
              </div>
            )}
          </div>
        )}

        <QuotaStrip
          deviceName={dest.name}
          deviceLabel={dest.alias || dest.name}
          agent={agent}
          online={online}
          compact
        />

        <form
          className="space-y-2"
          onSubmit={(e) => {
            e.preventDefault();
            void handleSubmit();
          }}
        >
          <InputGroup className="rounded-2xl bg-background">
            {totalAttached > 0 && (
              <InputGroupAddon
                align="block-start"
                className="min-w-0 flex-wrap gap-1.5 border-b border-border/60 pb-2"
              >
                {attachments.map((file, index) => (
                  <Button
                    key={`att-${index}-${file.name}`}
                    type="button"
                    variant="secondary"
                    size="xs"
                    disabled={busy}
                    title={file.name}
                    aria-label={'移除附件 ' + file.name}
                    onClick={() => setAttachments(attachments.filter((_, i) => i !== index))}
                    className="max-w-full"
                  >
                    <Paperclip aria-hidden="true" />
                    <span className="truncate">{file.name}</span>
                    <X aria-hidden="true" />
                  </Button>
                ))}
                {outbox.map((name) => (
                  <Button
                    key={`outbox-${name}`}
                    type="button"
                    variant="secondary"
                    size="xs"
                    disabled={busy}
                    title={'发件箱 · ' + name}
                    aria-label={'移除发件箱文件 ' + name}
                    onClick={() => setOutbox(outbox.filter((item) => item !== name))}
                    className="max-w-full"
                  >
                    <FolderUp aria-hidden="true" />
                    <span className="truncate">{name}</span>
                    <X aria-hidden="true" />
                  </Button>
                ))}
              </InputGroupAddon>
            )}

            <InputGroupTextarea
              ref={textareaRef}
              aria-label="快捷任务内容"
              rows={4}
              readOnly={busy}
              value={prompt}
              onChange={(e) => updatePrompt(e.target.value)}
              onKeyDown={(e) => {
                if (e.nativeEvent.isComposing || e.keyCode === 229 || e.key === 'Process') return;
                if (e.key !== 'Enter' || e.repeat) return;
                if (e.metaKey || e.ctrlKey || (!e.shiftKey && !e.altKey)) {
                  e.preventDefault();
                  void handleSubmit();
                }
              }}
              placeholder={`输入要交给 ${dest.alias || dest.name} 处理的任务…`}
              className="max-h-[30dvh] min-h-24 resize-none px-3.5 pt-3 text-sm leading-relaxed"
            />

            <InputGroupAddon
              align="block-end"
              className="min-w-0 gap-1.5 border-t border-border/60 px-2 py-2 text-foreground sm:px-2.5"
            >
              {entry && (
                <PermissionPicker
                  triggerId="quick-permission"
                  key={`${dest.name}:${agent}`}
                  agent={agent}
                  modes={modes}
                  value={permission}
                  disabled={busy || !online}
                  onChange={(value) => {
                    if (modes.includes(value)) setSelection({ ...activeSelection, permission: value });
                  }}
                />
              )}

              <div className="@container flex min-w-0 flex-1 items-center justify-end">
                <div className="inline-flex min-w-0 max-w-full items-center gap-0.5 rounded-full border border-border/80 bg-muted/75 p-0.5 transition-colors hover:border-input">
                  <HarnessSelect
                    triggerId="quick-agent"
                    agent={agent}
                    agents={agents}
                    catalog={targetCatalog?.agents}
                    disabled={busy || !online || !targetCatalog}
                    onChange={(value) => setSelection(selectionFor(targetCatalog, value))}
                  />
                  <span aria-hidden="true" className="mx-0.5 h-4 w-px shrink-0 bg-border/90" />
                  <ModelPicker
                    triggerId="quick-model"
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
                    disabled={busy || !online || !entry}
                    onModelChange={(nextModel) =>
                      setSelection(
                        selectionFor(targetCatalog, agent, {
                          model: nextModel,
                          permission,
                          ...(supportsSwarm ? { swarm: Boolean(activeSelection.swarm) } : {}),
                        }),
                      )
                    }
                    onEffortChange={(value) => setSelection({ ...activeSelection, effort: value })}
                    onSpeedChange={(speed) => setSelection({ ...activeSelection, speed })}
                    onSwarmChange={(swarm) => setSelection({ ...activeSelection, swarm })}
                  />
                </div>
              </div>

              <Button
                type="submit"
                size="icon"
                disabled={!canSubmit}
                aria-label="派发任务"
                title="派发任务 (Enter / Ctrl+Enter)"
                className="size-9 shrink-0 rounded-full"
              >
                {busy ? (
                  <LoaderCircle className="size-4 motion-safe:animate-spin" aria-hidden="true" />
                ) : (
                  <ArrowUp className="size-4.5" strokeWidth={2.5} aria-hidden="true" />
                )}
              </Button>
            </InputGroupAddon>
          </InputGroup>

          <div className="flex flex-wrap items-center justify-between gap-x-3 gap-y-1 text-xs">
            <span className="min-w-0 wrap-anywhere text-muted-foreground">
              {!online ? (
                '目标设备离线，恢复连接后可派发'
              ) : !targetCatalog ? (
                '正在加载目标设备模型目录…'
              ) : !entry ? (
                '目标设备暂无可用代理'
              ) : needsPermission ? (
                <span className="inline-flex items-center gap-1 font-medium text-amber-800">
                  <ShieldAlert className="size-3.5 shrink-0" aria-hidden="true" />
                  请先在左侧显式选择权限模式
                </span>
              ) : !permissionReady ? (
                <span className="text-amber-800">Codex 权限目录不可用，请刷新设备</span>
              ) : warning ? (
                <span className="text-amber-800">{warning}</span>
              ) : (
                '派发后保持当前窗口不变'
              )}
            </span>
            <span className="shrink-0 text-[11px] text-muted-foreground/85">
              Enter 派发 · Shift+Enter 换行
            </span>
          </div>
        </form>
      </div>
    </div>
  );
}
