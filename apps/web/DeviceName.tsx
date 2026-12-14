import { useRef, useState } from 'react';
import { Pencil, RotateCcw } from 'lucide-react';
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
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select';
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
    <div className="flex min-w-0 items-center gap-1 sm:max-w-[23rem] sm:shrink-0">
      <Select value={selected?.name ?? ''} disabled={!devices.length} onValueChange={choose}>
        <SelectTrigger
          id="target"
          aria-label="目标电脑"
          data-value={selected?.name ?? ''}
          className="min-h-10 min-w-0 bg-muted py-1 text-left data-[size=default]:h-auto *:data-[slot=select-value]:block *:data-[slot=select-value]:min-w-0"
        >
          <SelectValue placeholder="选择电脑">
            {selected && (
              <span className="flex min-w-0 flex-col text-left leading-4 min-[480px]:flex-row min-[480px]:items-center min-[480px]:gap-1.5">
                <span className="truncate font-semibold">{selected.alias || selected.name}</span>
                <span className="text-xs whitespace-normal wrap-anywhere text-muted-foreground min-[480px]:max-w-40 min-[480px]:shrink-0">
                  <span className="hidden min-[480px]:inline">· </span>
                  {system(selected)}
                </span>
              </span>
            )}
          </SelectValue>
        </SelectTrigger>
        <SelectContent
          position="popper"
          align="start"
          collisionPadding={10}
          className="max-w-[min(24rem,calc(100vw-20px))]"
        >
          <SelectGroup>
            {devices.map((device) => (
              <SelectItem
                key={device.name}
                value={device.name}
                data-value={device.name}
                className="min-h-10 whitespace-normal wrap-anywhere"
              >
                <span className="flex flex-col gap-0.5">
                  <span>
                    {device.alias || device.name} · {system(device)}
                  </span>
                  <span className="text-xs text-muted-foreground">
                    {device.alias && device.name + ' · '}
                    {device.online ? '在线' : '离线'}
                  </span>
                </span>
              </SelectItem>
            ))}
          </SelectGroup>
        </SelectContent>
      </Select>
      {selected && <RenameDevice device={selected} connected={connected} rename={rename} />}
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
      <AlertDialogTrigger asChild>
        <Button
          id="renameDevice"
          variant="ghost"
          size="icon-lg"
          aria-label="重命名设备"
          title="重命名设备"
          disabled={!connected}
          className="text-muted-foreground"
        >
          <Pencil />
        </Button>
      </AlertDialogTrigger>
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
