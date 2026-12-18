import { EllipsisVertical, X } from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import { attachmentExt, MAX_ATTACHMENTS } from '@/lib/attachments';
import { cn } from '@/lib/utils';

export type AttachmentTrayProps = {
  /** Files uploaded but not sent yet. */
  names: string[];
  onRemove: (index: number) => void;
  onClear: () => void;
  className?: string;
};

/** Pending uploads above the composer: "업로드된 파일 n/10" + removable cards. */
export function AttachmentTray({
  names,
  onRemove,
  onClear,
  className,
}: AttachmentTrayProps) {
  const [menuOpen, setMenuOpen] = useState(false);
  const menuRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!menuOpen) return;
    function onDown(e: MouseEvent) {
      if (!menuRef.current?.contains(e.target as Node)) setMenuOpen(false);
    }
    document.addEventListener('mousedown', onDown);
    return () => document.removeEventListener('mousedown', onDown);
  }, [menuOpen]);

  if (names.length === 0) return null;

  return (
    <div className={cn('flex flex-col items-start gap-2 text-left', className)}>
      <div ref={menuRef} className="relative">
        <div className="flex items-center gap-1 rounded-full border border-[var(--aura-chat-border)] bg-white py-1 pl-3 pr-1.5 text-sm text-[var(--aura-chat-ink)]">
          <span>
            업로드된 파일 {names.length}/{MAX_ATTACHMENTS}
          </span>
          <button
            type="button"
            className="rounded-full p-0.5 hover:bg-black/5"
            aria-label="업로드된 파일 메뉴"
            aria-expanded={menuOpen}
            onClick={() => setMenuOpen((o) => !o)}
          >
            <EllipsisVertical className="size-4" />
          </button>
        </div>
        {menuOpen ? (
          <div className="absolute left-0 top-full z-20 mt-1 min-w-28 rounded-lg border border-[var(--aura-chat-border)] bg-white py-1 text-sm shadow-md">
            <button
              type="button"
              className="block w-full px-3 py-1.5 text-left text-[var(--aura-chat-ink)] hover:bg-black/5"
              onClick={() => {
                setMenuOpen(false);
                onClear();
              }}
            >
              모두 삭제
            </button>
          </div>
        ) : null}
      </div>
      <ul className="flex flex-wrap gap-2 pt-1">
        {names.map((name, i) => (
          <li
            key={`${name}:${i}`}
            className="relative w-28 rounded-lg border border-[var(--aura-chat-border)] bg-white px-3 py-2.5 shadow-sm"
          >
            <p className="truncate text-xs font-medium text-[var(--aura-chat-ink)]" title={name}>
              {name}
            </p>
            <p className="text-[11px] text-[var(--aura-chat-tertiary)]">
              {attachmentExt(name)}
            </p>
            <button
              type="button"
              className="absolute -right-2 -top-2 flex size-5 items-center justify-center rounded-full bg-[#E1E2E6] text-[var(--aura-chat-ink)] hover:bg-[#d4d5da]"
              aria-label={`${name} 첨부 삭제`}
              onClick={() => onRemove(i)}
            >
              <X className="size-3" />
            </button>
          </li>
        ))}
      </ul>
    </div>
  );
}
