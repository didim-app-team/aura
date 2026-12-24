import { Ellipsis } from 'lucide-react';
import { useEffect, useId, useRef, useState } from 'react';
import { Button } from '@/components/ui/button';
import { cn } from '@/lib/utils';

export type RowMenuItem = {
  label: string;
  onSelect: () => void;
  disabled?: boolean;
  /** Red and set apart from the items above it. */
  danger?: boolean;
};

const WIDTH = 160;
const ITEM_HEIGHT = 36;

/**
 * "⋯" menu for a table row. A native popover: it opens above everything, so the table's scroll box cannot
 * cut it off, and the browser closes it on Escape or an outside click.
 */
export function RowMenu({ label, items }: { label: string; items: RowMenuItem[] }) {
  const id = useId();
  const menu = useRef<HTMLDivElement>(null);
  const [open, setOpen] = useState(false);
  const [pos, setPos] = useState({ top: 0, left: 0 });

  // The menu is fixed to the window, so scrolling would leave it behind its row.
  useEffect(() => {
    if (!open) return;
    const close = () => menu.current?.hidePopover();
    window.addEventListener('scroll', close, true);
    window.addEventListener('resize', close);
    return () => {
      window.removeEventListener('scroll', close, true);
      window.removeEventListener('resize', close);
    };
  }, [open]);

  return (
    <>
      <Button
        size="sm"
        variant="outline"
        type="button"
        className="px-2"
        aria-label={label}
        aria-expanded={open}
        title="More actions"
        popoverTarget={id}
        onClick={(e) => {
          const r = e.currentTarget.getBoundingClientRect();
          const height = items.length * ITEM_HEIGHT + 16;
          const below = r.bottom + 4;
          setPos({
            top: below + height > window.innerHeight ? Math.max(4, r.top - 4 - height) : below,
            left: Math.max(4, r.right - WIDTH),
          });
        }}
      >
        <Ellipsis className="h-4 w-4" aria-hidden />
      </Button>
      <div
        ref={menu}
        id={id}
        popover="auto"
        onToggle={(e) => setOpen(e.newState === 'open')}
        style={{ position: 'fixed', inset: 'auto', margin: 0, width: WIDTH, ...pos }}
        className="rounded-md border border-neutral-200 bg-white py-1 text-left shadow-lg"
      >
        {items.map((item) => (
          <button
            key={item.label}
            type="button"
            disabled={item.disabled}
            className={cn(
              'block h-9 w-full px-3 text-left text-sm hover:bg-neutral-100 disabled:opacity-50',
              item.danger && 'mt-1 border-t border-neutral-200 text-red-600 hover:bg-red-50'
            )}
            onClick={() => {
              menu.current?.hidePopover();
              item.onSelect();
            }}
          >
            {item.label}
          </button>
        ))}
      </div>
    </>
  );
}
