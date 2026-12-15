import { useRef, useState, type KeyboardEvent } from 'react';
import {
  AlertCircle,
  Check,
  ChevronDown,
  CornerDownLeft,
  Infinity as InfinityIcon,
  Network,
  PencilLine,
  Search,
  Sparkles,
  X,
  Zap,
} from 'lucide-react';
import type { Speed } from '../../packages/protocol/jobs.js';
import { speedNames } from './types';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover';
import { cn } from '@/lib/utils';
import { preferredEffort } from './agentSelection';
import { HarnessIcon } from './HarnessSelect';
import { harnessName } from './harnesses';
import { ModelLabel } from './ModelLabel';

const effortNames: Record<string, string> = {
  none: '无',
  minimal: 'Minimal',
  low: 'Low',
  medium: 'Medium',
  high: 'High',
  xhigh: 'XHigh',
  max: 'Max',
  ultra: 'Ultra',
  persistent: 'Persistent',
  on: '开启',
  off: '关闭',
};

const shortEffortNames: Record<string, string> = {
  minimal: 'Min',
  medium: 'Med',
};

const effortRanks: Record<string, number> = {
  none: 0,
  off: 0,
  minimal: 1,
  low: 1,
  medium: 2,
  on: 2,
  high: 3,
  xhigh: 4,
  max: 4,
  ultra: 4,
};

const speedBars: Record<Speed, string> = {
  standard: 'w-2',
  fast: 'w-3.5',
  ultrafast: 'w-5',
};

const aliasNames: Record<string, string> = {
  sonnet: 'Sonnet',
  opus: 'Opus',
  haiku: 'Haiku',
};

function effortName(value: string) {
  if (!value) return '请选择';
  return Object.hasOwn(effortNames, value) ? effortNames[value] : value;
}

function shortEffortName(value: string, compact: boolean) {
  if (compact && Object.hasOwn(shortEffortNames, value)) return shortEffortNames[value];
  return effortName(value);
}

function effortRank(value: string) {
  return Object.hasOwn(effortRanks, value) ? effortRanks[value] : 2;
}

function formatModel(
  model: string,
  names?: Record<string, string>,
): { title: string; subtitle?: string; provider?: string } {
  if (!model) return { title: '选择模型' };
  if (names && Object.hasOwn(names, model)) {
    const title = names[model];
    return { title, subtitle: title === model ? undefined : model };
  }
  if (Object.hasOwn(aliasNames, model)) {
    return { title: aliasNames[model], subtitle: '别名 · ' + model };
  }
  const slash = model.indexOf('/');
  if (slash > 0 && slash < model.length - 1) {
    return {
      title: model.slice(slash + 1),
      provider: model.slice(0, slash),
    };
  }
  const gpt = model.replace(
    /^gpt-(\d+(?:\.\d+)?)(?:-([a-z]+))?$/,
    (_, version: string, family?: string) =>
      'GPT-' + version + (family ? ' ' + family[0].toUpperCase() + family.slice(1) : ''),
  );
  if (gpt !== model) return { title: gpt, subtitle: model };
  return { title: model };
}

function EffortBars({
  effort,
  active,
  className,
}: {
  effort: string;
  active?: boolean;
  className?: string;
}) {
  const rank = effortRank(effort);
  const heights = [3.5, 6, 8.5, 11];
  return (
    <svg viewBox="0 0 14 12" aria-hidden="true" className={cn('size-3.5 shrink-0', className)}>
      {heights.map((height, index) => {
        const lit = index < rank;
        return (
          <rect
            key={index}
            x={1 + index * 3.3}
            y={12 - height}
            width={2.1}
            height={height}
            rx={1}
            fill="currentColor"
            opacity={lit ? (active ? 1 : 0.95) : 0.22}
          />
        );
      })}
    </svg>
  );
}

type Props = {
  triggerId?: string;
  agent: string;
  model: string;
  models: string[];
  modelNames?: Record<string, string>;
  effort: string;
  levels: string[];
  speed?: Speed;
  speeds: Speed[];
  onSpeedChange: (value: Speed) => void;
  swarm?: boolean;
  supportsSwarm?: boolean;
  onSwarmChange?: (value: boolean) => void;
  modelEfforts?: Record<string, string[]>;
  modelSpeeds?: Record<string, Speed[]>;
  sourceLabel?: string;
  warning?: string;
  notes: string;
  disabled: boolean;
  onModelChange: (id: string) => void;
  onEffortChange: (value: string) => void;
};

export function ModelPicker(props: Props) {
  const { model, effort, levels, disabled } = props;
  const name = formatModel(model, props.modelNames).title;
  const missingEffort = !!levels.length && !effort;
  const canSwarm = props.agent === 'agy' && !!props.supportsSwarm;
  const swarmActive = canSwarm && !!props.swarm;
  const persistent = effort === 'persistent';
  const accelerated = props.speed && props.speed !== 'standard' ? props.speed : undefined;
  const strength = persistent ? '持续思考' : effortName(effort);
  const summary = [
    name,
    levels.length && '思考强度 ' + strength,
    props.speed && '速度 ' + speedNames[props.speed],
    swarmActive && 'Swarm',
  ]
    .filter(Boolean)
    .join(' · ');

  return (
    <Popover>
      <PopoverTrigger asChild>
        <Button
          id={props.triggerId ?? 'model'}
          type="button"
          variant="ghost"
          disabled={disabled}
          data-value={model}
          data-effort={effort}
          data-speed={props.speed}
          data-swarm={swarmActive ? 'true' : 'false'}
          title={summary}
          aria-label={'选择模型和思考强度，' + summary}
          className="group/model h-8 min-w-0 shrink gap-1.5 rounded-full px-2.5 text-[13px] font-medium text-foreground transition-all hover:bg-background/85 aria-expanded:bg-background aria-expanded:shadow-[0_1px_2px_rgba(19,47,40,0.07)] max-[380px]:gap-1 max-[380px]:px-1.5"
        >
          <ModelLabel className="min-w-0">{name}</ModelLabel>
          {accelerated && (
            <span
              className={cn(
                'inline-flex h-5 shrink-0 items-center gap-0.5 rounded-full px-1.5 text-[11px] leading-none font-semibold text-primary ring-1 transition-colors',
                accelerated === 'ultrafast'
                  ? 'bg-highlight ring-primary/20'
                  : 'bg-highlight/65 ring-primary/15',
              )}
            >
              <Zap aria-hidden="true" className="size-3 shrink-0 fill-current" />
              <span className="@max-[20rem]:hidden">{speedNames[accelerated]}</span>
              {accelerated === 'ultrafast' && (
                <span
                  aria-hidden="true"
                  className="hidden text-[10px] leading-none font-bold @max-[20rem]:inline"
                >
                  +
                </span>
              )}
            </span>
          )}
          {persistent ? (
            <span className="inline-flex h-5 shrink-0 items-center gap-1 rounded-full bg-primary px-1.5 text-[11px] leading-none font-semibold text-highlight shadow-2xs">
              <InfinityIcon aria-hidden="true" className="size-3.5 shrink-0" />
              <span
                className={cn(
                  'truncate',
                  accelerated || swarmActive ? '@max-[21rem]:hidden' : '@max-[15rem]:hidden',
                )}
              >
                持续思考
              </span>
            </span>
          ) : missingEffort ? (
            <span className="inline-flex h-5 shrink-0 items-center rounded-full bg-amber-500/15 px-1.5 text-[11px] leading-none font-medium text-amber-800">
              选择强度
            </span>
          ) : !!levels.length && effort ? (
            <span className="inline-flex h-5 max-w-24 shrink-0 items-center gap-1 rounded-full bg-accent px-1.5 text-[11px] leading-none font-semibold text-accent-foreground">
              <EffortBars effort={effort} className="size-3 shrink-0" />
              <span
                className={cn('truncate', accelerated ? '@max-[14rem]:hidden' : '@max-[11.5rem]:hidden')}
              >
                {strength}
              </span>
            </span>
          ) : (
            !swarmActive && (
              <ChevronDown
                aria-hidden="true"
                className="size-3.5 shrink-0 text-muted-foreground/80 transition-transform duration-150 group-aria-expanded/model:rotate-180 max-[380px]:hidden"
              />
            )
          )}
          {swarmActive && (
            <span className="inline-flex h-5 shrink-0 items-center gap-1 rounded-full bg-primary px-1.5 text-[11px] leading-none font-semibold text-highlight shadow-2xs @max-[20rem]:px-1">
              <Network aria-hidden="true" className="size-3 shrink-0" />
              <span className="@max-[20rem]:hidden">Swarm</span>
            </span>
          )}
        </Button>
      </PopoverTrigger>
      <PopoverContent
        id="modelPicker"
        aria-label="模型和思考强度"
        side="top"
        align="end"
        sideOffset={10}
        collisionPadding={10}
        className="flex max-h-[min(35rem,var(--radix-popover-content-available-height,calc(100dvh-20px)))] w-[22rem] max-w-[calc(100vw-20px)] flex-col gap-0 overflow-hidden rounded-3xl border border-border/90 bg-popover p-0 shadow-[0_14px_38px_-10px_rgba(19,47,40,0.18),0_2px_8px_rgba(19,47,40,0.06)]"
      >
        <CommandSheet {...props} />
      </PopoverContent>
    </Popover>
  );
}

// Each open starts on the active selection. Partially typed input filters the
// list and only replaces the active model when explicitly submitted.
function CommandSheet(props: Props) {
  const { agent, model, models, modelNames, modelEfforts, modelSpeeds, sourceLabel, onModelChange } =
    props;
  const inputRef = useRef<HTMLInputElement>(null);
  const listRef = useRef<HTMLDivElement>(null);
  const [query, setQuery] = useState('');
  const trimmed = query.trim();
  const lowered = trimmed.toLowerCase();

  const installedOnly = agent === 'ollama';
  const custom = !!model && !models.includes(model);
  const baseRows = models.map((id) => ({ id, ...formatModel(id, modelNames) }));

  const filtered = lowered
    ? baseRows.filter(
        (row) =>
          row.id.toLowerCase().includes(lowered) ||
          row.title.toLowerCase().includes(lowered) ||
          row.provider?.toLowerCase().includes(lowered),
      )
    : baseRows;

  const exactMatch = models.includes(trimmed);
  const canUse = !!trimmed && (exactMatch || !installedOnly);

  function choose(id: string) {
    if (model !== id) onModelChange(id);
    setQuery('');
  }

  function submitQuery() {
    if (canUse) choose(trimmed);
  }

  function handleListKeyDown(e: KeyboardEvent<HTMLDivElement>) {
    const items = e.currentTarget.querySelectorAll<HTMLButtonElement>('[role="option"]');
    if (!items.length) return;
    const index = Array.from(items).indexOf(e.target as HTMLButtonElement);
    const last = items.length - 1;
    let next: number;
    switch (e.key) {
      case 'ArrowUp':
        if (index === 0) {
          e.preventDefault();
          inputRef.current?.focus();
          return;
        }
        next = Math.max(0, index - 1);
        break;
      case 'ArrowDown':
        next = Math.min(last, index + 1);
        break;
      case 'Home':
        next = 0;
        break;
      case 'End':
        next = last;
        break;
      default:
        return;
    }
    e.preventDefault();
    items[next]?.focus();
  }

  return (
    <>
      <div className="flex shrink-0 items-center justify-between gap-2 border-b border-border/70 px-3.5 py-2.5">
        <div className="flex min-w-0 items-center gap-2">
          <HarnessIcon agent={agent} className="size-4.5" />
          <h3 className="truncate text-sm font-semibold text-foreground">
            {harnessName(agent) || '模型'} · 模型
          </h3>
        </div>
        {sourceLabel && (
          <span
            className="max-w-[52%] shrink-0 truncate rounded-full bg-muted px-2 py-0.5 text-[11px] text-muted-foreground"
            title={sourceLabel}
          >
            {sourceLabel}
          </span>
        )}
      </div>

      <div className="shrink-0 border-b border-border/60 px-3 py-2">
        <div className="relative flex items-center">
          <Search
            aria-hidden="true"
            className="pointer-events-none absolute left-2.5 size-3.5 text-muted-foreground"
          />
          <Input
            ref={inputRef}
            id="customModel"
            aria-label={installedOnly ? '搜索已安装的模型' : '搜索或输入自定义模型 ID'}
            placeholder={installedOnly ? '搜索已安装的模型…' : '搜索模型，或输入自定义 ID 回车…'}
            autoComplete="off"
            autoCapitalize="off"
            spellCheck={false}
            maxLength={160}
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Escape' && query) {
                e.stopPropagation();
                setQuery('');
                return;
              }
              if (e.key === 'ArrowDown') {
                const first = listRef.current?.querySelector<HTMLButtonElement>('[role="option"]');
                if (first) {
                  e.preventDefault();
                  first.focus();
                }
                return;
              }
              if (e.key !== 'Enter' || e.nativeEvent.isComposing) return;
              e.preventDefault();
              submitQuery();
            }}
            className={cn(
              'h-8 rounded-xl border-border/75 bg-muted/50 pl-8 text-xs shadow-none',
              trimmed ? 'pr-20' : 'pr-3',
            )}
          />
          {trimmed && (
            <div className="absolute right-1.5 flex items-center gap-1">
              <button
                type="button"
                aria-label="清空输入"
                onClick={() => {
                  setQuery('');
                  inputRef.current?.focus();
                }}
                className="rounded-full p-1 text-muted-foreground hover:bg-muted hover:text-foreground"
              >
                <X className="size-3" aria-hidden="true" />
              </button>
              {canUse && (
                <button
                  type="button"
                  aria-label={exactMatch ? '使用匹配模型' : '使用自定义模型 ID'}
                  onClick={submitQuery}
                  className="inline-flex h-6 items-center gap-0.5 rounded-lg bg-primary px-2 text-[11px] font-medium text-primary-foreground transition-opacity hover:opacity-90"
                >
                  使用
                  <CornerDownLeft className="size-2.5" aria-hidden="true" />
                </button>
              )}
            </div>
          )}
        </div>
      </div>

      <div className="flex min-h-0 flex-1 flex-col overflow-y-auto overscroll-contain">
        <div
          ref={listRef}
          role="listbox"
          aria-label="选择模型"
          onKeyDown={handleListKeyDown}
          className="min-h-16 flex-1 space-y-0.5 overflow-y-auto overscroll-contain p-2"
        >
          {custom && model && !lowered && (
            <button
              type="button"
              role="option"
              aria-selected={true}
              autoFocus
              tabIndex={0}
              data-value={model}
              onClick={() => {
                setQuery(model);
                inputRef.current?.focus();
              }}
              className="flex w-full items-center gap-2.5 rounded-xl bg-secondary/80 px-2.5 py-2 text-left ring-1 ring-primary/15 transition-colors outline-none focus-visible:ring-2 focus-visible:ring-ring"
            >
              <span className="min-w-0 flex-1">
                <span className="flex items-center gap-1.5">
                  <ModelLabel className="text-[13px] font-medium text-foreground" title={model}>
                    {model}
                  </ModelLabel>
                  <span className="shrink-0 rounded-full bg-background/90 px-1.5 py-0.5 text-[10px] font-medium text-muted-foreground">
                    自定义
                  </span>
                </span>
              </span>
              <PencilLine className="size-3.5 shrink-0 text-muted-foreground" aria-hidden="true" />
              <span className="flex size-5 shrink-0 items-center justify-center rounded-full bg-primary text-highlight">
                <Check className="size-3" strokeWidth={3} aria-hidden="true" />
              </span>
            </button>
          )}

          {filtered.map((row, index) => {
            const selected = !custom && row.id === model;
            const rowLevels =
              modelEfforts && Object.hasOwn(modelEfforts, row.id) ? modelEfforts[row.id] : undefined;
            const rowSpeeds =
              modelSpeeds && Object.hasOwn(modelSpeeds, row.id) ? modelSpeeds[row.id] : undefined;
            const rowHasFast = rowSpeeds?.some((s) => s !== 'standard') ?? false;
            return (
              <button
                key={row.id}
                type="button"
                role="option"
                aria-selected={selected}
                autoFocus={selected}
                tabIndex={selected || (!model && index === 0) ? 0 : -1}
                data-value={row.id}
                onClick={() => choose(row.id)}
                className={cn(
                  'flex w-full items-center gap-2 rounded-xl px-2.5 py-2 text-left transition-colors outline-none focus-visible:ring-2 focus-visible:ring-ring',
                  selected
                    ? 'bg-secondary/80 text-foreground ring-1 ring-primary/15'
                    : 'text-foreground hover:bg-muted/75',
                )}
              >
                <span className="min-w-0 flex-1">
                  <span className="flex items-center gap-1.5">
                    <ModelLabel className="text-[13px] font-medium leading-snug" title={row.id}>
                      {row.title}
                    </ModelLabel>
                    {row.provider && (
                      <span className="shrink-0 rounded-md bg-muted px-1.5 py-0.5 font-mono text-[10px] leading-none text-muted-foreground">
                        {row.provider}
                      </span>
                    )}
                  </span>
                  {row.subtitle && (
                    <span className="mt-0.5 block truncate font-mono text-[11px] leading-tight text-muted-foreground">
                      {row.subtitle}
                    </span>
                  )}
                </span>
                {rowHasFast && (
                  <span
                    aria-hidden="true"
                    className={cn(
                      'inline-flex shrink-0 items-center gap-1',
                      selected ? 'text-accent-foreground/80' : 'text-muted-foreground/60',
                    )}
                  >
                    <span title="支持加速">
                      <Zap className="size-3" />
                    </span>
                  </span>
                )}
                {rowLevels && rowLevels.length === 0 && (
                  <span className="shrink-0 text-[10px] text-muted-foreground/75">固定强度</span>
                )}
                {selected && (
                  <span className="flex size-5 shrink-0 items-center justify-center rounded-full bg-primary text-highlight">
                    <Check className="size-3" strokeWidth={3} aria-hidden="true" />
                  </span>
                )}
              </button>
            );
          })}

          {canUse && !exactMatch && (
            <button
              type="button"
              role="option"
              aria-selected={false}
              data-value="@@custom@@"
              onClick={() => choose(trimmed)}
              className="flex w-full items-center gap-2 rounded-xl border border-dashed border-primary/30 bg-secondary/35 px-2.5 py-2 text-left text-xs text-foreground transition-colors hover:bg-secondary/70"
            >
              <PencilLine className="size-3.5 shrink-0 text-accent-foreground" aria-hidden="true" />
              <span className="min-w-0 flex-1 truncate">
                使用自定义 ID <code className="font-mono font-semibold">{trimmed}</code>
              </span>
            </button>
          )}

          {!filtered.length && !canUse && !custom && (
            <p className="px-3 py-4 text-center text-xs text-muted-foreground">
              {installedOnly ? '未找到已安装的模型' : '当前代理无目录模型，可在上方直接输入模型 ID'}
            </p>
          )}
        </div>

        <EffortDeck key={model} {...props} />
      </div>
    </>
  );
}

// Persistent occupies the effort slot. Speed and agy Swarm are independent.
function EffortDeck({
  agent,
  model,
  levels,
  effort,
  speed,
  speeds,
  swarm,
  supportsSwarm,
  warning,
  notes,
  onEffortChange,
  onSpeedChange,
  onSwarmChange,
}: Props) {
  const hasPersistent = levels.includes('persistent');
  const options = levels.filter((v) => v !== 'persistent');
  const persistentActive = effort === 'persistent';
  const canSwarm = agent === 'agy' && !!supportsSwarm;
  const swarmActive = canSwarm && !!swarm;
  const accelerated = speed && speed !== 'standard' ? speed : undefined;
  const [previous, setPrevious] = useState('');
  const position = persistentActive
    ? options.includes(previous)
      ? previous
      : preferredEffort(options)
    : effort;
  const focusValue = options.includes(position) ? position : options[0];
  const compactLabels = options.length >= 5;
  const hasSpeedChoices = speeds.length > 1;
  const modeHint = [
    persistentActive && options.length > 0 && `持续思考中 · 再次点击可切回 ${effortName(position)}`,
    !hasSpeedChoices && accelerated && '加速可能消耗更多额度',
  ]
    .filter(Boolean)
    .join(' · ');

  function handleOptionKeyDown<T extends string>(
    e: KeyboardEvent<HTMLDivElement>,
    values: T[],
    select: (value: T) => void,
  ) {
    const items = e.currentTarget.querySelectorAll('button');
    if (!items.length) return;
    const index = Array.from(items).indexOf(e.target as HTMLButtonElement);
    const last = items.length - 1;
    let next: number;
    switch (e.key) {
      case 'ArrowLeft':
      case 'ArrowUp':
        next = Math.max(0, index - 1);
        break;
      case 'ArrowRight':
      case 'ArrowDown':
        next = Math.min(last, index + 1);
        break;
      case 'Home':
        next = 0;
        break;
      case 'End':
        next = last;
        break;
      default:
        return;
    }
    e.preventDefault();
    const target = items[next];
    target?.focus();
    const nextValue = values[next];
    if (nextValue !== undefined) select(nextValue);
  }

  return (
    <div className="shrink-0 border-t border-border/80 bg-muted/45 px-3.5 py-2.5">
      {levels.length > 0 ? (
        <div>
          <div className="mb-1.5 flex flex-wrap items-center gap-1.5">
            <div className="mr-auto flex min-w-0 items-center gap-1.5">
              {persistentActive ? (
                <InfinityIcon className="size-3.5 shrink-0 text-accent-foreground" aria-hidden="true" />
              ) : (
                <EffortBars effort={position} className="size-3.5 text-accent-foreground" />
              )}
              <span className="text-xs font-semibold text-foreground">思考强度</span>
            </div>
            {hasPersistent && (
              <button
                type="button"
                aria-pressed={persistentActive}
                disabled={persistentActive && !options.length}
                aria-label="持续思考"
                title={
                  persistentActive && options.length > 0
                    ? `持续思考（已开启，点击切回 ${effortName(position)}）`
                    : '持续思考（Persistent）'
                }
                onClick={() => {
                  if (!persistentActive) setPrevious(effort);
                  onEffortChange(persistentActive ? position : 'persistent');
                }}
                className={cn(
                  'inline-flex h-7 shrink-0 items-center gap-1 rounded-full border px-2 text-[11px] font-semibold transition-all outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:cursor-default disabled:opacity-90',
                  persistentActive
                    ? 'border-primary bg-primary text-highlight shadow-2xs'
                    : 'border-border/85 bg-background text-muted-foreground hover:border-primary/30 hover:bg-secondary/50 hover:text-foreground',
                )}
              >
                <InfinityIcon className="size-3" aria-hidden="true" />
                持续思考
              </button>
            )}
          </div>
          {options.length > 0 && (
            <div
              id="effort"
              role="radiogroup"
              aria-label="思考强度"
              onKeyDown={(e) => handleOptionKeyDown(e, options, onEffortChange)}
              className={cn(
                'flex min-w-0 flex-1 flex-nowrap items-center gap-0.5 overflow-x-auto rounded-xl bg-background/95 p-0.5 ring-1 ring-border/80 transition-opacity [scrollbar-width:none] [&::-webkit-scrollbar]:hidden',
                persistentActive && 'opacity-65 hover:opacity-100 focus-within:opacity-100',
              )}
            >
              {options.map((value, index) => {
                const selected = !persistentActive && effort === value;
                const remembered = persistentActive && value === position;
                const focusable = value === focusValue;
                const barWidth =
                  value === 'none' || value === 'off'
                    ? 'w-1.5'
                    : index / Math.max(1, options.length - 1) <= 0.35
                      ? 'w-3'
                      : index / Math.max(1, options.length - 1) <= 0.7
                        ? 'w-4'
                        : 'w-5';
                return (
                  <button
                    key={value}
                    type="button"
                    role="radio"
                    aria-checked={selected}
                    tabIndex={focusable ? 0 : -1}
                    data-effort-option={value}
                    title={effortName(value)}
                    onClick={() => onEffortChange(value)}
                    className={cn(
                      'relative flex h-8 min-w-0 shrink-0 flex-col items-center justify-center gap-0.5 rounded-[10px] text-[11px] font-medium whitespace-nowrap transition-all outline-none focus-visible:ring-2 focus-visible:ring-ring',
                      compactLabels ? 'flex-auto px-1' : 'flex-1 px-1.5',
                      selected
                        ? 'bg-primary text-primary-foreground shadow-xs'
                        : 'text-muted-foreground hover:bg-muted/85 hover:text-foreground',
                    )}
                  >
                    <span className="leading-none">{shortEffortName(value, compactLabels)}</span>
                    <span
                      aria-hidden="true"
                      className={cn(
                        'h-0.5 rounded-full transition-all',
                        barWidth,
                        selected ? 'bg-highlight' : remembered ? 'bg-primary/35' : 'bg-border',
                      )}
                    />
                  </button>
                );
              })}
            </div>
          )}
        </div>
      ) : (
        <div className="flex items-center gap-2 text-xs text-muted-foreground">
          <Sparkles className="size-3.5 shrink-0 opacity-60" aria-hidden="true" />
          <span>{model ? '当前模型不支持调节思考强度' : '选择一个模型以配置思考强度'}</span>
        </div>
      )}

      {hasSpeedChoices && (
        <div className="mt-2.5 border-t border-border/65 pt-2">
          <div className="mb-1.5 flex min-w-0 items-center justify-between gap-2">
            <span className="flex shrink-0 items-center gap-1.5 text-xs font-semibold text-foreground">
              <Zap
                className={cn('size-3.5 text-accent-foreground', accelerated && 'fill-current')}
                aria-hidden="true"
              />
              速度
            </span>
            {accelerated && (
              <span className="truncate rounded-full bg-amber-500/12 px-2 py-0.5 text-[10px] leading-tight font-medium text-amber-800">
                加速可能消耗更多额度
              </span>
            )}
          </div>
          <div
            role="group"
            aria-label="生成速度"
            onKeyDown={(e) => handleOptionKeyDown(e, speeds, onSpeedChange)}
            className="flex min-w-0 items-center gap-0.5 rounded-xl bg-background/95 p-0.5 ring-1 ring-border/80"
          >
            {speeds.map((value) => {
              const active = speed === value;
              const boosted = value !== 'standard';
              return (
                <button
                  key={value}
                  type="button"
                  aria-pressed={active}
                  data-speed-option={value}
                  onClick={() => onSpeedChange(value)}
                  className={cn(
                    'relative flex h-8 min-w-0 flex-1 flex-col items-center justify-center gap-0.5 rounded-[10px] px-1.5 text-[11px] font-medium whitespace-nowrap transition-all outline-none focus-visible:ring-2 focus-visible:ring-ring',
                    active
                      ? 'bg-primary text-primary-foreground shadow-xs'
                      : 'text-muted-foreground hover:bg-muted/85 hover:text-foreground',
                  )}
                >
                  <span className="inline-flex items-center gap-0.5 leading-none">
                    {boosted && (
                      <Zap
                        aria-hidden="true"
                        className={cn(
                          'size-2.5 shrink-0',
                          active ? 'fill-current text-highlight' : 'text-accent-foreground/70',
                        )}
                      />
                    )}
                    <span>{speedNames[value]}</span>
                  </span>
                  <span
                    aria-hidden="true"
                    className={cn(
                      'h-0.5 rounded-full transition-all',
                      speedBars[value],
                      active ? (boosted ? 'bg-highlight' : 'bg-primary-foreground/55') : 'bg-border',
                    )}
                  />
                </button>
              );
            })}
          </div>
        </div>
      )}

      {canSwarm && (
        <div className="mt-2.5 border-t border-border/65 pt-2">
          <div className="flex min-w-0 items-center justify-between gap-2">
            <div className="flex min-w-0 items-center gap-1.5">
              <Network
                className={cn(
                  'size-3.5 shrink-0',
                  swarmActive ? 'text-primary' : 'text-accent-foreground',
                )}
                aria-hidden="true"
              />
              <span className="truncate text-xs font-semibold text-foreground">多代理协作</span>
              <code className="shrink-0 rounded bg-background/80 px-1 py-0.5 font-mono text-[10px] leading-none text-muted-foreground ring-1 ring-border/70">
                /swarm
              </code>
            </div>
            <button
              type="button"
              aria-label="Swarm"
              aria-pressed={swarmActive}
              title={
                swarmActive
                  ? '已开启 Swarm · 本次发送使用 /swarm 组织多代理协作，可能消耗更多额度'
                  : '开启 Swarm · 本次发送使用 /swarm 组织多代理协作，可能消耗更多额度'
              }
              onClick={() => onSwarmChange?.(!swarmActive)}
              className={cn(
                'inline-flex h-7 shrink-0 items-center gap-1 rounded-full border px-2.5 text-[11px] font-semibold transition-all outline-none focus-visible:ring-2 focus-visible:ring-ring',
                swarmActive
                  ? 'border-primary bg-primary text-highlight shadow-2xs'
                  : 'border-border/85 bg-background text-muted-foreground hover:border-primary/30 hover:bg-secondary/50 hover:text-foreground',
              )}
            >
              <Network className="size-3" aria-hidden="true" />
              Swarm
            </button>
          </div>
          {swarmActive && (
            <p className="mt-1.5 rounded-lg bg-amber-500/10 px-2 py-1 text-[11px] leading-4 text-amber-800">
              本次发送使用 <code className="font-mono font-semibold">/swarm</code>{' '}
              组织多代理协作，可能消耗更多额度
            </p>
          )}
        </div>
      )}

      {warning ? (
        <p className="mt-2 flex items-start gap-1 text-[11px] leading-4 wrap-anywhere text-amber-800">
          <AlertCircle className="mt-0.5 size-3 shrink-0" aria-hidden="true" />
          <span>{warning}</span>
        </p>
      ) : (
        (modeHint || notes) && (
          <p className="mt-2 text-[11px] leading-4 text-balance wrap-anywhere text-muted-foreground">
            {modeHint || notes}
          </p>
        )
      )}
    </div>
  );
}
