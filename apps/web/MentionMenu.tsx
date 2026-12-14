import { useEffect, type RefObject } from 'react';
import { Laptop, SquareTerminal } from 'lucide-react';
import { cn } from '@/lib/utils';
import { HarnessIcon } from './HarnessSelect';
import { harnessName } from './harnesses';
import type { Catalog, Device } from './types';

export type MentionQuery = {
  start: number;
  query: string;
  device?: Device;
  kind: 'device' | 'agent' | 'command';
};

export type MentionOption = {
  id: string;
  token: string;
  label: string;
  secondary?: string;
  meta?: string;
  disabled?: boolean;
  online?: boolean;
  isCurrent?: boolean;
  kind: 'device' | 'agent' | 'command';
  agent?: string;
};

function fuzzyScore(text: string, query: string): number {
  if (!query) return 1;
  const hay = text.toLowerCase();
  const needle = query.toLowerCase();
  if (!hay) return 0;
  if (hay === needle) return 4;
  if (hay.startsWith(needle)) return 3;
  if (hay.includes(needle)) return 2;
  let pos = 0;
  for (let i = 0; i < hay.length && pos < needle.length; i++) {
    if (hay[i] === needle[pos]) pos++;
  }
  return pos === needle.length ? 1 : 0;
}

export function buildMentionItems(
  query: MentionQuery,
  devices: Device[],
  target: string,
  deviceCatalog?: Catalog,
): MentionOption[] {
  const q = query.query.trim();
  if (query.kind === 'device') {
    return devices
      .map((device, index) => {
        const score = Math.max(
          fuzzyScore(device.alias, q),
          fuzzyScore(device.name, q),
          fuzzyScore(device.os, q),
        );
        return { device, index, score };
      })
      .filter((entry) => entry.score > 0)
      .sort(
        (a, b) =>
          Number(b.device.online) - Number(a.device.online) || b.score - a.score || a.index - b.index,
      )
      .map(({ device }) => ({
        id: 'mention-device-' + device.name,
        token: '@' + device.name,
        label: device.alias || device.name,
        secondary: device.alias && device.alias !== device.name ? device.name : undefined,
        meta: device.os || undefined,
        disabled: !device.online,
        online: device.online,
        isCurrent: device.name === target,
        kind: 'device' as const,
      }));
  }

  const device = query.device;
  if (!device) return [];

  if (query.kind === 'agent') {
    const agents = Object.keys(deviceCatalog?.agents ?? {});
    return agents
      .map((agent, index) => {
        const name = harnessName(agent);
        const score = Math.max(fuzzyScore(agent, q), fuzzyScore(name, q));
        const models = deviceCatalog?.agents[agent]?.models.length ?? 0;
        return { agent, name, models, index, score };
      })
      .filter((entry) => entry.score > 0)
      .sort((a, b) => b.score - a.score || a.index - b.index)
      .map(({ agent, name, models }) => ({
        id: 'mention-agent-' + device.name + '-' + agent,
        token: '@' + device.name + '/' + agent,
        label: name,
        secondary: name.toLowerCase() !== agent.toLowerCase() ? agent : undefined,
        meta: models > 0 ? `${models} 个模型` : undefined,
        disabled: !device.online,
        kind: 'agent' as const,
        agent,
      }));
  }

  const commands = deviceCatalog?.commands ?? [];
  return commands
    .map((cmd, index) => ({ cmd, index, score: fuzzyScore(cmd, q) }))
    .filter((entry) => entry.score > 0)
    .sort((a, b) => b.score - a.score || a.index - b.index)
    .map(({ cmd }) => ({
      id: 'mention-command-' + device.name + '-' + cmd,
      token: '@' + device.name + ':' + cmd,
      label: ':' + cmd,
      meta: '快捷命令',
      disabled: !device.online,
      kind: 'command' as const,
    }));
}

type Props = {
  query: MentionQuery;
  items: MentionOption[];
  activeId?: string;
  catalogLoaded: boolean;
  menuRef: RefObject<HTMLDivElement | null>;
  onActiveChange: (id: string) => void;
  onPick: (token: string) => void;
};

export function MentionMenu({
  query,
  items,
  activeId,
  catalogLoaded,
  menuRef,
  onActiveChange,
  onPick,
}: Props) {
  useEffect(() => {
    if (!activeId) return;
    document.getElementById(activeId)?.scrollIntoView({ block: 'nearest' });
  }, [activeId]);

  const device = query.device;
  const deviceLabel = device ? device.alias || device.name : '';
  const heading =
    query.kind === 'device'
      ? '提及设备'
      : query.kind === 'agent'
        ? `${deviceLabel} · 选择代理`
        : `${deviceLabel} · 选择命令`;

  const emptyText =
    query.kind === 'device'
      ? '未匹配到设备'
      : device && !device.online
        ? '设备当前离线'
        : !catalogLoaded
          ? '正在获取设备目录…'
          : query.kind === 'agent'
            ? query.query
              ? '未匹配到代理'
              : '该设备暂无可用代理'
            : query.query
              ? '未匹配到已登记命令'
              : '该设备未登记快捷命令';

  return (
    <div
      ref={menuRef}
      id="mentionMenu"
      className="absolute bottom-full left-0 z-50 mb-1.5 flex w-full max-w-[23rem] flex-col overflow-hidden rounded-2xl border border-border/90 bg-popover text-popover-foreground shadow-[0_14px_38px_-10px_rgba(19,47,40,0.18),0_2px_8px_rgba(19,47,40,0.06)]"
      onMouseDown={(e) => e.preventDefault()}
    >
      <div className="flex items-center justify-between gap-2 border-b border-border/70 px-3 py-2">
        <span className="min-w-0 truncate text-xs font-medium text-foreground">{heading}</span>
        <span className="shrink-0 text-[11px] text-muted-foreground">
          {query.kind === 'device' ? '/ 代理 · : 命令' : 'Enter 选择'}
        </span>
      </div>
      <div
        role="listbox"
        aria-label={heading}
        className="max-h-56 space-y-0.5 overflow-y-auto overscroll-contain p-1.5"
      >
        {items.length ? (
          items.map((item) => {
            const active = !item.disabled && item.id === activeId;
            return (
              <button
                key={item.id}
                id={item.id}
                type="button"
                role="option"
                data-value={item.token}
                aria-selected={active}
                aria-disabled={item.disabled || undefined}
                disabled={item.disabled}
                onMouseMove={() => {
                  if (!item.disabled) onActiveChange(item.id);
                }}
                onClick={() => {
                  if (!item.disabled) onPick(item.token);
                }}
                className={cn(
                  'flex min-h-10 w-full items-center gap-2 rounded-xl px-2.5 py-1.5 text-left text-[13px] transition-colors outline-none focus-visible:ring-2 focus-visible:ring-ring',
                  item.disabled
                    ? 'cursor-not-allowed opacity-50'
                    : active
                      ? 'bg-secondary/90 text-foreground ring-1 ring-primary/15'
                      : 'text-foreground/90 hover:bg-muted/80',
                )}
              >
                {item.kind === 'device' ? (
                  <span className="relative flex size-5 shrink-0 items-center justify-center">
                    <Laptop className="size-4 text-muted-foreground" aria-hidden="true" />
                    <span
                      aria-hidden="true"
                      className={cn(
                        'absolute -right-0.5 -bottom-0.5 size-2 rounded-full ring-2 ring-popover',
                        item.online ? 'bg-emerald-600' : 'bg-muted-foreground/45',
                      )}
                    />
                  </span>
                ) : item.kind === 'agent' && item.agent ? (
                  <HarnessIcon agent={item.agent} className="size-4.5" />
                ) : (
                  <SquareTerminal
                    className="size-4 shrink-0 text-accent-foreground"
                    aria-hidden="true"
                  />
                )}

                <span className="min-w-0 flex-1">
                  <span className="flex min-w-0 items-center gap-1.5">
                    <span
                      className={cn(
                        'truncate font-medium',
                        item.kind === 'command' && 'font-mono text-xs',
                      )}
                    >
                      {item.label}
                    </span>
                    {item.isCurrent && (
                      <span className="shrink-0 rounded-full bg-accent px-1.5 py-0.5 text-[10px] leading-none font-medium text-accent-foreground">
                        当前
                      </span>
                    )}
                    {item.kind === 'device' && !item.online && (
                      <span className="shrink-0 rounded-full bg-muted px-1.5 py-0.5 text-[10px] leading-none text-muted-foreground">
                        离线
                      </span>
                    )}
                  </span>
                  {(item.secondary || item.meta) && (
                    <span className="mt-0.5 flex min-w-0 items-center gap-1.5 text-[11px] text-muted-foreground">
                      {item.secondary && <span className="truncate font-mono">{item.secondary}</span>}
                      {item.secondary && item.meta && <span aria-hidden="true">·</span>}
                      {item.meta && <span className="truncate">{item.meta}</span>}
                    </span>
                  )}
                </span>
              </button>
            );
          })
        ) : (
          <p className="px-3 py-4 text-center text-xs text-muted-foreground">{emptyText}</p>
        )}
      </div>
    </div>
  );
}
