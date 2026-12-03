import { useState } from 'react';
import { copyText } from '@/lib/copy-text';
import { shortId } from '@/lib/display';
import { cn } from '@/lib/utils';
import { useToast } from '@/stores/toast';

type Props = {
  value: string;
  className?: string;
};

export function CopyableId({ value, className }: Props) {
  const [copied, setCopied] = useState(false);
  const pushToast = useToast((s) => s.push);
  if (!value) return null;

  async function copy() {
    const ok = await copyText(value);
    if (ok) {
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1200);
      return;
    }
    setCopied(false);
    pushToast('Copy failed — select and copy manually', 'error');
  }

  return (
    <button
      type="button"
      title={`${value} · click to copy`}
      onClick={copy}
      className={cn(
        'font-mono text-xs text-neutral-600 underline-offset-2 hover:underline',
        className
      )}
    >
      {copied ? 'copied' : shortId(value)}
    </button>
  );
}
