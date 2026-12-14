import { AlertCircle, AtSign, Send, Sparkles, SquareTerminal } from 'lucide-react';
import { cn } from '@/lib/utils';
import type { Selection } from './agentSelection';
import type { Preset } from './fleet';
import { harnessName } from './harnesses';
import type { Mention } from './mentions';
import type { Device } from './types';

function deviceText(device: Device) {
  return device.alias && device.alias !== device.name ? `${device.alias} (${device.name})` : device.name;
}

function uniqueDevices(mentions: Mention[]) {
  const seen = new Set<string>();
  const list: Device[] = [];
  for (const m of mentions) {
    if (!seen.has(m.device.name)) {
      seen.add(m.device.name);
      list.push(m.device);
    }
  }
  return list;
}

type Props = {
  mentions: Mention[];
  mode: 'direct' | 'reference';
  currentDevice?: Device;
  target: string;
  error?: string;
  notice?: string;
  presets: Preset[];
  selection?: Selection;
  disabled: boolean;
  onModeChange: (mode: 'direct' | 'reference') => void;
  onApplyPreset: (preset: Preset) => void;
};

export function MentionBar({
  mentions,
  mode,
  currentDevice,
  target,
  error,
  notice,
  presets,
  selection,
  disabled,
  onModeChange,
  onApplyPreset,
}: Props) {
  const first = mentions[0];
  if (!first && !error) return null;

  const direct = !!first && mode === 'direct';
  const extraRefs = direct ? uniqueDevices(mentions.slice(1)) : [];
  const allRefs = uniqueDevices(mentions);
  const currentLabel = currentDevice ? deviceText(currentDevice) : target;

  return (
    <div
      id="mentionBar"
      data-mode={first ? mode : undefined}
      className="flex min-w-0 flex-col gap-1.5 rounded-2xl border border-border/80 bg-sidebar/75 px-3 py-2 text-xs text-foreground"
    >
      {first && (
        <div className="flex min-w-0 flex-wrap items-center justify-between gap-1.5">
          <div className="flex min-w-0 flex-1 flex-wrap items-center gap-1.5">
            {direct ? (
              <>
                <span className="inline-flex min-w-0 max-w-full items-center gap-1 rounded-full bg-primary/10 px-2 py-0.5 font-medium text-primary">
                  {first.command ? (
                    <SquareTerminal
                      className="size-3.5 shrink-0 text-accent-foreground"
                      aria-hidden="true"
                    />
                  ) : (
                    <Send className="size-3 shrink-0 text-accent-foreground" aria-hidden="true" />
                  )}
                  <span className="shrink-0">直达</span>
                  <span className="truncate font-semibold">
                    {first.device.alias || first.device.name}
                  </span>
                  {first.device.alias && first.device.alias !== first.device.name && (
                    <code className="truncate font-mono text-[11px] font-normal text-muted-foreground">
                      {first.device.name}
                    </code>
                  )}
                </span>
                {first.command && (
                  <code className="max-w-full truncate rounded-full bg-accent px-2 py-0.5 font-mono text-[11px] font-medium text-accent-foreground">
                    :{first.command}
                  </code>
                )}
                {!first.command && first.agent && (
                  <span className="max-w-full truncate rounded-full bg-accent px-2 py-0.5 text-[11px] font-medium text-accent-foreground">
                    /{harnessName(first.agent)}
                  </span>
                )}
                {!first.device.online && (
                  <span className="shrink-0 rounded-full bg-destructive/10 px-2 py-0.5 text-[11px] font-medium text-destructive">
                    设备离线
                  </span>
                )}
                {extraRefs.length > 0 && (
                  <span className="min-w-0 truncate text-[11px] text-muted-foreground">
                    + 引用 {extraRefs.map(deviceText).join('、')}
                  </span>
                )}
              </>
            ) : (
              <span className="flex min-w-0 max-w-full flex-wrap items-center gap-1 text-left">
                <span className="inline-flex min-w-0 max-w-full items-center gap-1 rounded-full bg-background/90 px-2 py-0.5 font-medium text-foreground ring-1 ring-border/80">
                  <AtSign className="size-3 shrink-0 text-accent-foreground" aria-hidden="true" />
                  <span className="truncate">发给 {currentLabel}</span>
                </span>
                <span className="min-w-0 wrap-anywhere text-muted-foreground">
                  引用 {allRefs.map(deviceText).join('、')}
                </span>
              </span>
            )}
          </div>

          <div
            role="group"
            aria-label="提及发送模式"
            className="inline-flex shrink-0 items-center rounded-full border border-border/80 bg-background p-0.5"
          >
            <button
              type="button"
              disabled={disabled}
              aria-pressed={direct}
              onClick={() => onModeChange('direct')}
              className={cn(
                'h-6 rounded-full px-2 text-[11px] font-medium transition-colors outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-50',
                direct
                  ? 'bg-primary text-primary-foreground shadow-xs'
                  : 'text-muted-foreground hover:text-foreground',
              )}
            >
              直达
            </button>
            <button
              type="button"
              disabled={disabled}
              aria-pressed={!direct}
              onClick={() => onModeChange('reference')}
              className={cn(
                'h-6 rounded-full px-2 text-[11px] font-medium transition-colors outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-50',
                !direct
                  ? 'bg-primary text-primary-foreground shadow-xs'
                  : 'text-muted-foreground hover:text-foreground',
              )}
            >
              引用
            </button>
          </div>
        </div>
      )}

      {direct && !first.command && first.device.online && presets.length > 0 && (
        <div className="flex min-w-0 flex-wrap items-center gap-1 border-t border-border/60 pt-1.5">
          <span className="inline-flex shrink-0 items-center gap-1 text-[11px] text-muted-foreground">
            <Sparkles className="size-3 text-accent-foreground" aria-hidden="true" />
            预设
          </span>
          {presets.map((preset) => {
            const active =
              selection?.agent === preset.agent &&
              selection?.model === preset.model &&
              selection?.effort === preset.effort;
            const detail = [harnessName(preset.agent), preset.model, preset.effort]
              .filter(Boolean)
              .join(' · ');
            return (
              <button
                key={preset.label}
                type="button"
                disabled={disabled}
                title={detail}
                aria-pressed={active}
                onClick={() => onApplyPreset(preset)}
                className={cn(
                  'inline-flex h-6 max-w-full items-center rounded-full border px-2 text-[11px] font-medium transition-colors outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-50',
                  active
                    ? 'border-primary/40 bg-secondary text-accent-foreground'
                    : 'border-border/80 bg-background text-foreground/85 hover:bg-muted',
                )}
              >
                <span className="truncate">{preset.label}</span>
              </button>
            );
          })}
        </div>
      )}

      {error ? (
        <p role="alert" className="flex min-w-0 items-start gap-1.5 text-left text-xs text-destructive">
          <AlertCircle className="mt-0.5 size-3.5 shrink-0" aria-hidden="true" />
          <span className="min-w-0 wrap-anywhere">{error}</span>
        </p>
      ) : (
        notice && (
          <p role="status" className="min-w-0 text-left text-[11px] text-muted-foreground">
            {notice}
          </p>
        )
      )}
    </div>
  );
}
