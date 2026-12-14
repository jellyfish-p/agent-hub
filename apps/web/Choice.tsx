import {
  Select,
  SelectContent,
  SelectGroup,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select';
import { cn } from '@/lib/utils';

type Props = {
  id: string;
  label: string;
  options: { value: string; label: string }[];
  value: string;
  onValueChange: (value: string) => void;
  disabled?: boolean;
  className?: string;
  placeholder?: string;
  'aria-describedby'?: string;
  onCloseAutoFocus?: (event: Event) => void;
};

// The protocol uses '' for client defaults. Radix reserves '' for an unset select,
// so prefix every option, including user-provided model and command names.
export function Choice({
  id,
  label,
  options,
  value,
  onValueChange,
  disabled,
  className,
  placeholder,
  onCloseAutoFocus,
  'aria-describedby': description,
}: Props) {
  return (
    <Select
      value={options.some((item) => item.value === value) ? ':' + value : ''}
      disabled={disabled || !options.length}
      onValueChange={(next) => {
        if (next.startsWith(':')) onValueChange(next.slice(1));
      }}
    >
      <SelectTrigger
        id={id}
        aria-label={label}
        aria-describedby={description}
        data-value={value}
        className={cn(
          'w-full min-w-0 bg-background data-[size=default]:h-10 *:data-[slot=select-value]:block *:data-[slot=select-value]:truncate',
          className,
        )}
      >
        <SelectValue placeholder={placeholder} />
      </SelectTrigger>
      <SelectContent
        position="popper"
        align="start"
        collisionPadding={10}
        className="max-w-[min(32rem,calc(100vw-20px))]"
        onCloseAutoFocus={onCloseAutoFocus}
      >
        <SelectGroup>
          {options.map((item) => (
            <SelectItem
              key={item.value}
              value={':' + item.value}
              data-value={item.value}
              className="min-h-9 wrap-anywhere"
            >
              {item.label}
            </SelectItem>
          ))}
        </SelectGroup>
      </SelectContent>
    </Select>
  );
}
