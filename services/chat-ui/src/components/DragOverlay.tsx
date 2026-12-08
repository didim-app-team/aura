import { useEffect, useState, type ReactNode } from 'react';
import { cn } from '@/lib/utils';

export type DragOverlayProps = {
  enabled?: boolean;
  onDropFiles: (files: File[]) => void;
  children: ReactNode;
  className?: string;
};

/** Full-area drag-and-drop overlay for chat attachments. */
export function DragOverlay({
  enabled = true,
  onDropFiles,
  children,
  className,
}: DragOverlayProps) {
  const [active, setActive] = useState(false);

  useEffect(() => {
    if (!enabled) setActive(false);
  }, [enabled]);

  function hasFiles(e: React.DragEvent): boolean {
    return Array.from(e.dataTransfer?.types || []).includes('Files');
  }

  return (
    <div
      className={cn('relative', className)}
      onDragEnter={(e) => {
        if (!enabled || !hasFiles(e)) return;
        e.preventDefault();
        setActive(true);
      }}
      onDragOver={(e) => {
        if (!enabled || !hasFiles(e)) return;
        e.preventDefault();
        e.dataTransfer.dropEffect = 'copy';
      }}
      onDragLeave={(e) => {
        if (!enabled) return;
        if (e.currentTarget.contains(e.relatedTarget as Node)) return;
        setActive(false);
      }}
      onDrop={(e) => {
        if (!enabled) return;
        e.preventDefault();
        setActive(false);
        const list = e.dataTransfer?.files;
        if (!list?.length) return;
        onDropFiles(Array.from(list));
      }}
    >
      {children}
      {active ? (
        <div
          className="pointer-events-none absolute inset-0 z-20 flex items-center justify-center rounded-xl border-2 border-dashed border-[var(--aura-chat-accent,#2563eb)] bg-[color-mix(in_srgb,var(--aura-chat-accent,#2563eb)_12%,transparent)]"
          aria-hidden
        >
          <p className="text-sm font-medium text-[var(--aura-chat-ink)]">
            파일을 놓아 첨부
          </p>
        </div>
      ) : null}
    </div>
  );
}
