import type { ReactNode } from 'react';
import { Button } from '@/components/ui/button';
import { cn } from '@/lib/utils';

const DRAWER_SIZE_CLASS = {
  /** ~28rem — short forms */
  md: 'max-w-md',
  /** ~36rem */
  lg: 'max-w-xl',
  /** ~42rem — Config JSON / multi-field overlays */
  xl: 'max-w-2xl',
} as const;

export type DrawerSize = keyof typeof DRAWER_SIZE_CLASS;

export type DrawerProps = {
  open: boolean;
  title: string;
  onClose: () => void;
  children: ReactNode;
  footer?: ReactNode;
  /** Default `md`. Use `xl` for Config override editors. */
  size?: DrawerSize;
  /** Stack above another drawer (e.g. Secret write-only). */
  elevated?: boolean;
};

export function Drawer({
  open,
  title,
  onClose,
  children,
  footer,
  size = 'md',
  elevated = false,
}: DrawerProps) {
  if (!open) return null;

  return (
    <div
      className={cn(
        'fixed inset-0 flex justify-end',
        elevated ? 'z-50' : 'z-40'
      )}
      data-testid="drawer"
    >
      <button
        type="button"
        className="absolute inset-0 bg-neutral-950/30"
        aria-label="Close drawer"
        onClick={onClose}
      />
      <aside
        className={cn(
          'relative z-10 flex h-full w-full flex-col border-l border-neutral-200 bg-white shadow-sm',
          DRAWER_SIZE_CLASS[size]
        )}
        role="dialog"
        aria-modal="true"
        aria-labelledby="drawer-title"
      >
        <div className="flex items-center justify-between border-b px-4 py-3">
          <h2 id="drawer-title" className="text-base font-semibold">
            {title}
          </h2>
          <Button type="button" variant="ghost" size="sm" onClick={onClose}>
            Close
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
