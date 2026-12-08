import type { ReactNode } from 'react';
import { Button } from '@/components/ui/button';
import { cn } from '@/lib/utils';

export type DrawerProps = {
  open: boolean;
  title: string;
  onClose: () => void;
  children: ReactNode;
  footer?: ReactNode;
};

export function Drawer({ open, title, onClose, children, footer }: DrawerProps) {
  if (!open) return null;

  return (
    <div className="fixed inset-0 z-40 flex justify-end" data-testid="drawer">
      <button
        type="button"
        className="absolute inset-0 bg-neutral-950/30 animate-in fade-in"
        aria-label="닫기"
        onClick={onClose}
      />
      <aside
        className={cn(
          'relative z-10 flex h-full w-full max-w-md flex-col border-l border-[var(--aura-chat-border)] bg-white shadow-[var(--shadow-8)]',
          'translate-x-0 transition-transform duration-200 ease-out',
        )}
        role="dialog"
        aria-modal="true"
        aria-labelledby="drawer-title"
      >
        <div className="flex items-center justify-between border-b border-[var(--aura-chat-border)] px-4 py-3">
          <h2 id="drawer-title" className="text-base font-semibold text-[var(--aura-chat-ink)]">
            {title}
          </h2>
          <Button type="button" variant="ghost" size="sm" onClick={onClose}>
            닫기
          </Button>
        </div>
        <div className="flex-1 overflow-auto px-4 py-3">{children}</div>
        {footer ? (
          <div className="border-t px-4 py-3">{footer}</div>
        ) : null}
      </aside>
    </div>
  );
}
