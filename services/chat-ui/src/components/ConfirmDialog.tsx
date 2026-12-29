import { X } from 'lucide-react';
import { useEffect } from 'react';
import { Button } from '@/components/ui/button';

export type ConfirmDialogProps = {
  open: boolean;
  title: string;
  message: string;
  confirmLabel?: string;
  cancelLabel?: string;
  /** Start on cancel so a stray Enter does not discard input. */
  focusCancel?: boolean;
  /** Red confirm button for destructive actions (delete). */
  destructive?: boolean;
  busy?: boolean;
  onConfirm: () => void;
  onCancel: () => void;
};

/** Small centered confirm (배포 · 삭제 · 빌더 종료). Stacks above the builder modal. */
export function ConfirmDialog({
  open,
  title,
  message,
  confirmLabel = '확인',
  cancelLabel = '닫기',
  focusCancel = false,
  destructive = false,
  busy = false,
  onConfirm,
  onCancel,
}: ConfirmDialogProps) {
  useEffect(() => {
    if (!open) return;
    function onKey(e: KeyboardEvent) {
      if (e.key === 'Escape' && !busy) {
        e.stopPropagation();
        onCancel();
      }
    }
    document.addEventListener('keydown', onKey, true);
    return () => document.removeEventListener('keydown', onKey, true);
  }, [open, busy, onCancel]);

  if (!open) return null;
  return (
    <div
      className="fixed inset-0 z-[60] flex items-center justify-center bg-black/40 p-4"
      role="presentation"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget && !busy) onCancel();
      }}
    >
      <div
        className="w-full max-w-sm rounded-lg bg-white p-5 shadow-[var(--shadow-16)]"
        role="alertdialog"
        aria-modal="true"
        aria-labelledby="confirm-dialog-title"
        aria-describedby="confirm-dialog-desc"
      >
        <div className="flex items-start justify-between gap-3">
          <h2
            id="confirm-dialog-title"
            className="text-base font-semibold text-[var(--aura-chat-ink)]"
          >
            {title}
          </h2>
          <button
            type="button"
            className="rounded p-0.5 text-[var(--aura-chat-muted)] hover:bg-[#F0F0F0]"
            aria-label="닫기"
            disabled={busy}
            onClick={onCancel}
          >
            <X className="size-4" />
          </button>
        </div>
        <p
          id="confirm-dialog-desc"
          className="mt-2 text-sm text-[var(--aura-chat-muted)]"
        >
          {message}
        </p>
        <div className="mt-5 flex justify-end gap-2">
          <Button
            type="button"
            variant="outline"
            size="sm"
            autoFocus={focusCancel}
            disabled={busy}
            onClick={onCancel}
          >
            {cancelLabel}
          </Button>
          <Button
            type="button"
            size="sm"
            variant={destructive ? 'destructive' : 'default'}
            autoFocus={!focusCancel}
            disabled={busy}
            onClick={onConfirm}
          >
            {confirmLabel}
          </Button>
        </div>
      </div>
    </div>
  );
}
