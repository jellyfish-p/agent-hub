import { useState, type KeyboardEvent } from 'react';
import { Check, ChevronDown, SquareTerminal } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover';
import { cn } from '@/lib/utils';
import type { Agent } from './types';
import { harnesses, harnessName } from './harnesses';

export function HarnessIcon({ agent, className }: { agent: string; className?: string }) {
  const icon = harnesses.get(agent)?.icon;
  const classes = cn('size-[18px] shrink-0', className);
  return icon ? (
    <img src={icon} className={classes} alt="" aria-hidden="true" />
  ) : (
    <SquareTerminal className={classes} aria-hidden="true" />
  );
}

function summaryFor(id: string, info?: Agent) {
  const meta = harnesses.get(id);
  const count = info?.models?.length ?? 0;
  const parts = [
    count > 0 ? `${count} 个模型` : meta?.subtitle || '手动输入模型 ID',
    info?.supports_steer ? '可追加指令' : info?.streaming ? '实时流输出' : '',
    (info?.efforts?.length ?? 0) > 0 ? '强度可调' : '',
  ].filter(Boolean);
  return parts.join(' · ');
}

type Props = {
  triggerId?: string;
  agent: string;
  agents: string[];
  catalog?: Record<string, Agent>;
  disabled: boolean;
  onChange: (agent: string) => void;
};

export function HarnessSelect({ triggerId, agent, agents, catalog, disabled, onChange }: Props) {
  const [open, setOpen] = useState(false);
  const [preview, setPreview] = useState(agent);
  const name = harnessName(agent) || '无可用代理';
  const activePreview = agents.includes(preview) ? preview : agent;
  const detail = activePreview ? summaryFor(activePreview, catalog?.[activePreview]) : '';

  function handleOpenChange(next: boolean) {
    if (next) setPreview(agent);
    setOpen(next);
  }

  function choose(value: string) {
    if (value !== agent) onChange(value);
    setOpen(false);
  }

  function handleKeyDown(e: KeyboardEvent<HTMLDivElement>) {
    const items = e.currentTarget.querySelectorAll<HTMLButtonElement>('[role="option"]');
    if (!items.length) return;
    const index = Array.from(items).indexOf(e.target as HTMLButtonElement);
    const last = items.length - 1;
    let next: number;
    switch (e.key) {
      case 'ArrowUp':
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
    <Popover open={open} onOpenChange={handleOpenChange}>
      <PopoverTrigger asChild>
        <Button
          id={triggerId ?? 'agent'}
          type="button"
          variant="outline"
          disabled={disabled || !agents.length}
          data-value={agent}
          aria-label={'选择 Harness，当前为' + name}
          title={name}
          className={cn(
            'group/agent min-w-0 text-[13px]',
            '@max-[18rem]:size-8 @max-[18rem]:justify-center @max-[18rem]:px-0 @max-[18rem]:[&>svg]:hidden',
          )}
        >
          <HarnessIcon agent={agent} className="size-4.5" />
          <span className="truncate @max-[18rem]:hidden">{name}</span>
          <ChevronDown
            aria-hidden="true"
            className="size-3.5 shrink-0 text-muted-foreground/80 transition-transform duration-150 group-aria-expanded/agent:rotate-180"
          />
        </Button>
      </PopoverTrigger>
      <PopoverContent
        id="harnessPicker"
        aria-label="选择 Harness"
        side="top"
        align="start"
        sideOffset={10}
        collisionPadding={10}
        className="max-h-(--radix-popover-content-available-height) w-64 max-w-[calc(100vw-20px)] gap-0 overflow-hidden p-0"
      >
        <div className="flex shrink-0 items-center justify-between px-3.5 pt-2.5 pb-2">
          <span className="text-xs font-medium text-muted-foreground">运行环境</span>
          <span className="text-[11px] text-muted-foreground/80 tabular-nums">{agents.length}</span>
        </div>
        <div
          role="listbox"
          aria-label="选择 Harness"
          onKeyDown={handleKeyDown}
          onMouseLeave={() => setPreview(agent)}
          className="min-h-0 flex-1 space-y-0.5 overflow-y-auto overscroll-contain px-1.5 pb-1.5"
        >
          {agents.map((id) => {
            const selected = id === agent;
            return (
              <button
                key={id}
                type="button"
                role="option"
                aria-selected={selected}
                autoFocus={selected}
                tabIndex={selected ? 0 : -1}
                data-value={id}
                onMouseEnter={() => setPreview(id)}
                onFocus={() => setPreview(id)}
                onClick={() => choose(id)}
                className={cn(
                  'flex h-9 w-full items-center gap-2.5 rounded-md px-2.5 text-left text-[13px] transition-colors outline-none focus-visible:ring-2 focus-visible:ring-ring',
                  selected
                    ? 'bg-secondary/85 font-medium text-foreground'
                    : 'font-normal text-foreground/90 hover:bg-muted/80',
                )}
              >
                <HarnessIcon agent={id} className="size-4.5" />
                <span className="min-w-0 flex-1 truncate">{harnessName(id)}</span>
                {selected && (
                  <span className="flex size-4.5 shrink-0 items-center justify-center rounded-full bg-primary text-primary-foreground">
                    <Check className="size-2.5" strokeWidth={3} aria-hidden="true" />
                  </span>
                )}
              </button>
            );
          })}
        </div>
        {detail && (
          <div className="shrink-0 border-t border-border/70 bg-muted/40 px-3.5 py-2 text-[11px] text-muted-foreground">
            <span className="block truncate">{detail}</span>
          </div>
        )}
      </PopoverContent>
    </Popover>
  );
}
