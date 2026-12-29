import { useRef, useState } from 'react';
import { Laptop, Pencil, RotateCcw } from 'lucide-react';
import {
  AlertDialog,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
  AlertDialogTrigger,
} from '@/components/ui/alert-dialog';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import {
  Select,
  SelectContent,
  SelectGroup,
  SelectItem,
  SelectLabel,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select';
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip';
import { cn } from '@/lib/utils';
import { message, type Device } from './types';

type Props = {
  devices: Device[];
  selected?: Device;
  connected: boolean;
  choose: (id: string) => void;
  rename: (alias: string) => Promise<void>;
};

function system(device: Device) {
  return device.os || '系统未知';
}

export function DeviceName({ devices, selected, connected, choose, rename }: Props) {
  return (
    <div
      role="group"
      aria-label="目标设备"
      className="inline-flex h-8 min-w-0 max-w-full items-center rounded-full border border-border/70 bg-muted/40 transition-colors hover:border-border sm:h-8 sm:max-w-[24rem] sm:shrink-0 sm:rounded-lg sm:bg-transparent sm:border-transparent sm:hover:bg-muted/60"
    >
      <Select value={selected?.name ?? ''} disabled={!devices.length} onValueChange={choose}>
        <SelectTrigger
          id="target"
          aria-label="目标电脑"
          data-value={selected?.name ?? ''}
          className={cn(
            'h-full min-w-0 flex-1 border-0 bg-transparent px-2.5 py-0 text-left text-[13px] shadow-none hover:bg-muted/60 focus-visible:z-10 data-[size=default]:h-full sm:px-2 sm:text-sm *:data-[slot=select-value]:flex *:data-[slot=select-value]:min-w-0 *:data-[slot=select-value]:items-center',
            selected ? 'rounded-l-full rounded-r-none sm:rounded-l-lg' : 'rounded-full sm:rounded-lg',
          )}
        >
          <SelectValue placeholder="选择电脑">
            {selected && (
              <span className="flex min-w-0 items-center gap-1.5">
                <Laptop
                  aria-hidden="true"
                  className="hidden size-3.5 shrink-0 text-muted-foreground min-[480px]:block"
                />
                <span className="max-w-full shrink-0 truncate font-semibold text-foreground min-[420px]:max-w-[60%] min-[480px]:max-w-44">
                  {selected.alias || selected.name}
                </span>
                <span
                  aria-hidden="true"
                  className="hidden shrink-0 text-xs text-muted-foreground/55 min-[420px]:inline"
                >
                  ·
                </span>
                <span className="min-w-0 truncate text-xs text-muted-foreground max-[420px]:sr-only">
                  {system(selected)}
                </span>
              </span>
            )}
          </SelectValue>
        </SelectTrigger>
        <SelectContent
          position="popper"
          align="start"
          sideOffset={6}
          collisionPadding={10}
          className="w-[min(22rem,calc(100vw-20px))] p-1"
        >
          <SelectGroup>
            <SelectLabel className="px-2.5 py-1.5 text-xs font-medium text-muted-foreground">
              切换目标设备
            </SelectLabel>
            {devices.map((device) => (
              <SelectItem
                key={device.name}
                value={device.name}
                data-value={device.name}
                className="min-h-10 rounded-lg px-2.5 py-2 whitespace-normal wrap-anywhere data-[state=checked]:bg-secondary/70"
              >
                <span className="flex min-w-0 flex-col gap-0.5">
                  <span className="flex items-center gap-1.5 font-medium">
                    <span
                      aria-hidden="true"
                      className={cn(
                        'size-1.5 shrink-0 rounded-full bg-muted-foreground/45',
                        device.online && 'bg-primary',
                      )}
                    />
                    <span className="truncate">{device.alias || device.name}</span>
                  </span>
                  <span className="text-xs text-muted-foreground">
                    {system(device)}
                    {device.alias && ' · ' + device.name}
                    {' · '}
                    {device.online ? '在线' : '离线'}
                  </span>
                </span>
              </SelectItem>
            ))}
          </SelectGroup>
        </SelectContent>
      </Select>
      {selected && (
        <>
          <span aria-hidden="true" className="h-4 w-px shrink-0 bg-border/75" />
          <RenameDevice device={selected} connected={connected} rename={rename} />
        </>
      )}
    </div>
  );
}

function RenameDevice({
  device,
  connected,
  rename,
}: Pick<Props, 'connected' | 'rename'> & { device: Device }) {
  const input = useRef<HTMLInputElement>(null);
  const [open, setOpen] = useState(false);
  const [value, setValue] = useState('');
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');

  async function save() {
    if (!connected || saving) return;
    const alias = value.trim();
    if (value && (!alias || /[\p{C}\uFFFD]/u.test(value))) {
      setError('请输入可见字符，或清空名称以恢复默认。');
      return;
    }
    setSaving(true);
    try {
      if (alias !== device.alias) await rename(alias);
      setOpen(false);
    } catch (err) {
      setError('保存失败，请重试。' + message(err));
    } finally {
      setSaving(false);
    }
  }

  return (
    <AlertDialog
      open={open}
      onOpenChange={(next) => {
        if (saving) return;
        if (next) {
          setValue(device.alias);
          setError('');
        }
        setOpen(next);
      }}
    >
      <Tooltip>
        <TooltipTrigger asChild>
          <AlertDialogTrigger asChild>
            <Button
              id="renameDevice"
              type="button"
              variant="ghost"
              aria-label="重命名设备"
              disabled={!connected}
              className="h-full w-7 shrink-0 rounded-l-none rounded-r-full px-0 text-xs font-medium text-muted-foreground hover:bg-muted/70 hover:text-foreground focus-visible:z-10 sm:w-7 sm:rounded-r-lg"
            >
              <Pencil className="size-3.5" aria-hidden="true" />
              <span className="sr-only">重命名</span>
            </Button>
          </AlertDialogTrigger>
        </TooltipTrigger>
        <TooltipContent side="bottom">重命名设备</TooltipContent>
      </Tooltip>
      <AlertDialogContent
        className="max-h-[calc(100dvh-2rem)] w-[calc(100%-2rem)] overflow-y-auto"
        onOpenAutoFocus={(event) => {
          event.preventDefault();
          input.current?.focus();
          input.current?.select();
        }}
      >
        <AlertDialogHeader className="place-items-start text-left">
          <AlertDialogTitle>重命名设备</AlertDialogTitle>
          <AlertDialogDescription className="wrap-anywhere">
            设备 ID <code>{device.name}</code> · {system(device)}
          </AlertDialogDescription>
        </AlertDialogHeader>
        <form
          className="grid min-w-0 gap-4"
          onSubmit={(event) => {
            event.preventDefault();
            void save();
          }}
        >
          <div className="grid gap-1.5">
            <div className="flex items-center justify-between">
              <Label htmlFor="deviceAlias">设备名称</Label>
              <Button
                id="resetDeviceAlias"
                type="button"
                variant="link"
                size="xs"
                disabled={!value || saving}
                onClick={() => {
                  setValue('');
                  setError('');
                  input.current?.focus();
                }}
              >
                <RotateCcw />
                恢复默认
              </Button>
            </div>
            <Input
              ref={input}
              id="deviceAlias"
              placeholder={device.name}
              value={value}
              maxLength={40}
              autoComplete="off"
              className="h-10"
              disabled={saving}
              aria-describedby="aliasHint"
              aria-invalid={!!error}
              onChange={(event) => {
                setValue(event.target.value);
                setError('');
              }}
            />
            <p id="aliasHint" className="text-xs leading-5 text-muted-foreground">
              最多 40 个字符。所有账号都能看到新名称，设备 ID 和任务历史保持不变。
            </p>
            {error && (
              <p role="alert" className="text-sm text-destructive">
                {error}
              </p>
            )}
          </div>
          <AlertDialogFooter className="flex-row justify-end">
            <AlertDialogCancel disabled={saving}>取消</AlertDialogCancel>
            <Button type="submit" id="saveDeviceAlias" disabled={!connected || saving}>
              {saving ? '保存中…' : '保存'}
            </Button>
          </AlertDialogFooter>
        </form>
      </AlertDialogContent>
    </AlertDialog>
  );
}
