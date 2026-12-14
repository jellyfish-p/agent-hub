import {
  Shield,
  ShieldAlert,
  ShieldBan,
  ShieldCheck,
  ShieldCog,
  ShieldLock,
  ShieldQuestion,
} from 'lucide-react';
import {
  Select,
  SelectContent,
  SelectGroup,
  SelectItem,
  SelectLabel,
  SelectTrigger,
} from '@/components/ui/select';
import { harnessName } from './harnesses';
import { cn } from '@/lib/utils';

function modeInfo(agent: string, value?: string) {
  const option = (label: string, hint: string, icon = Shield) => ({ label, hint, icon });
  switch (value) {
    case 'ask':
      return option(
        '请求审批',
        agent === 'codex' ? '可编辑工作区，额外权限由你确认' : '需要授权时，由你确认本次操作',
        ShieldQuestion,
      );
    case 'auto':
      if (agent === 'opencode') return option('自动批准', '自动允许未被本机规则禁止的操作', ShieldAlert);
      return option(
        '替我审批',
        agent === 'codex' ? '由 Codex 审查额外权限，必要时再询问你' : '由 Claude 自动评估工具请求',
        ShieldCheck,
      );
    case 'read-only':
      return option('只读', '在只读沙箱内运行，不申请额外权限', ShieldLock);
    case 'full':
      return option(
        '完全访问',
        agent === 'codex' ? '关闭沙箱和审批，以本机用户权限执行' : '自动批准所有工具权限请求',
        ShieldAlert,
      );
    case 'sandbox':
      return option('沙箱模式', '限制终端访问，需要授权时询问你', ShieldLock);
    case 'deny':
    case 'dontAsk':
      return option('拒绝额外权限', '自动拒绝需要确认的工具请求', ShieldBan);
    case 'default':
      if (agent === 'claude')
        return option('请求审批', '遵循本机规则，需要授权时询问你', ShieldQuestion);
      if (agent === 'gemini')
        return option('标准模式', '遵循本机规则，需交互确认的操作会被拒绝', Shield);
      break;
    case 'plan':
      return option('计划模式', '先分析并制定计划，工具调用遵循本机规则', ShieldLock);
    case 'auto_edit':
    case 'acceptEdits':
      return option('自动接受编辑', '自动允许文件编辑，其他操作按本机规则处理', ShieldCheck);
    case 'yolo':
    case 'bypassPermissions':
      return option('跳过审批', '自动允许工具调用，仍受本机策略限制', ShieldAlert);
  }
  if (value === 'unselected') return option('选择权限', '请选择本次任务的权限', ShieldQuestion);
  if (value === 'unrecorded') return option('权限未记录', '该任务未记录权限模式', ShieldCog);
  if (agent === 'ollama') return option('仅对话', '此连接器只发送对话，不调用本机工具', ShieldLock);
  if (agent === 'codex') return option('权限不可用', '请刷新设备，重新获取 Codex 可用权限', ShieldBan);
  return option('本机规则', '沿用目标电脑的工具权限设置', ShieldCog);
}

export const permissionLabel = (agent: string, value: string) => modeInfo(agent, value).label;

type Props = {
  triggerId?: string;
  agent: string;
  modes: string[];
  value?: string;
  disabled: boolean;
  onChange: (value: string) => void;
};

export function PermissionPicker({ triggerId, agent, modes, value, disabled, onChange }: Props) {
  const current = value ?? (modes.length ? (disabled ? 'unrecorded' : 'unselected') : 'local');
  const { label, icon: Icon } = modeInfo(agent, current);
  const name = harnessName(agent);
  return (
    <Select value={current} disabled={disabled} onValueChange={onChange}>
      <SelectTrigger
        id={triggerId ?? 'permission'}
        data-value={value ?? ''}
        title={name + ' · ' + label}
        aria-label={'权限模式，' + name + '，' + label}
        className={cn(
          'shrink-0 rounded-full border-0 px-2 text-[13px] font-medium hover:bg-muted aria-expanded:bg-muted data-[size=default]:h-9 max-sm:w-9 max-sm:justify-center max-sm:px-0 max-sm:[&>svg:last-child]:hidden',
          Icon === ShieldAlert ? 'text-amber-800' : 'text-accent-foreground',
        )}
      >
        <Icon className="size-[19px]" aria-hidden="true" />
        <span className="hidden sm:inline">{label}</span>
      </SelectTrigger>
      <SelectContent
        id="permissionPicker"
        position="popper"
        side="top"
        align="start"
        sideOffset={8}
        collisionPadding={10}
        className="w-[21rem] max-w-[calc(100vw-20px)] rounded-2xl border border-border/80 p-0.5 shadow-xl"
      >
        <SelectGroup>
          <SelectLabel className="px-3 py-2 font-medium">{name} · 权限</SelectLabel>
          {(modes.length ? modes : ['local']).map((mode) => {
            const { label, hint, icon: ModeIcon } = modeInfo(agent, mode);
            return (
              <SelectItem
                key={mode}
                value={mode}
                data-value={mode}
                textValue={label}
                className="rounded-xl py-2.5 pl-3 data-[state=checked]:bg-secondary/80"
              >
                <ModeIcon
                  className={cn(
                    'size-[18px] shrink-0',
                    ModeIcon === ShieldAlert ? 'text-amber-800' : 'text-accent-foreground',
                  )}
                  aria-hidden="true"
                />
                <span className="flex min-w-0 flex-col gap-0.5">
                  <span className="font-medium">{label}</span>
                  <span className="text-xs leading-5 text-muted-foreground">{hint}</span>
                </span>
              </SelectItem>
            );
          })}
        </SelectGroup>
      </SelectContent>
    </Select>
  );
}
