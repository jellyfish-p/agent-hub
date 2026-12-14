import { cn } from '@/lib/utils';

type Props = { children: string; className?: string; title?: string };

export function ModelLabel({ children, className, title }: Props) {
  const name = children.slice(children.lastIndexOf('/') + 1);
  const keepSuffix = /^(?:gpt|gemini|claude)(?:[\d._:\s-]|$)/i.test(name);

  // Put the ellipsis on the left without reversing version numbers or punctuation.
  return (
    <span dir={keepSuffix ? 'rtl' : 'ltr'} className={cn('truncate', className)} title={title}>
      <bdi dir="ltr">{children}</bdi>
    </span>
  );
}
