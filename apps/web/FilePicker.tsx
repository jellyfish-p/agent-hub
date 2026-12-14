import { useRef, type ComponentProps } from 'react';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';

type Props = Pick<
  ComponentProps<typeof Button>,
  'variant' | 'size' | 'className' | 'children' | 'title' | 'aria-label'
> &
  Pick<ComponentProps<'input'>, 'multiple' | 'accept' | 'disabled' | 'onChange'> & { id: string };

export function FilePicker({
  id,
  multiple,
  accept,
  disabled,
  onChange,
  variant = 'outline',
  ...button
}: Props) {
  const input = useRef<HTMLInputElement>(null);
  return (
    <>
      <Button
        type="button"
        id={id + 'Button'}
        variant={variant}
        disabled={disabled}
        onClick={() => input.current?.click()}
        {...button}
      />
      <Input
        hidden
        type="file"
        ref={input}
        id={id}
        accept={accept}
        multiple={multiple}
        disabled={disabled}
        onChange={onChange}
      />
    </>
  );
}
