import { useState } from 'react';
import { cn } from '@/lib/utils';

export type StatePanelProps = {
  state: unknown;
  className?: string;
};

export function StatePanel({ state, className }: StatePanelProps) {
  const [open, setOpen] = useState(true);
  if (state == null) return null;

  let body = '';
  try {
    body =
      typeof state === 'string' ? state : JSON.stringify(state, null, 2);
  } catch {
    body = String(state);
  }

  return (
    <aside
      className={cn(
        'shrink-0 border-l border-[var(--aura-chat-border)] bg-white',
        className,
      )}
      data-testid="state-panel"
    >
      <button
        type="button"
        className="flex w-full items-center justify-between border-b border-[var(--aura-chat-border)] px-3 py-2 text-left text-xs font-medium text-[var(--aura-chat-ink)]"
        onClick={() => setOpen((v) => !v)}
        aria-expanded={open}
      >
        Agent state
        <span className="text-[var(--aura-chat-muted)]">{open ? '▾' : '▸'}</span>
      </button>
      {open ? (
        <pre className="max-h-[min(50vh,28rem)] overflow-auto px-3 py-2 font-mono text-[11px] leading-relaxed text-[var(--aura-chat-ink)]">
          {body}
        </pre>
      ) : null}
    </aside>
  );
}
