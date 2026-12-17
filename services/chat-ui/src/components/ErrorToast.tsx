import { X } from 'lucide-react';
import errorUrl from '@/assets/icons/status/error.svg';
import { Button } from '@/components/ui/button';
import { copyText } from '@/lib/clipboard';

export type ErrorToastProps = {
  message: string;
  onClose: () => void;
};

export function ErrorToast({ message, onClose }: ErrorToastProps) {
  return (
    <div
      className="fixed right-4 top-[calc(var(--aura-chat-header-h)+1rem)] z-40 w-full max-w-sm rounded-lg border border-[var(--aura-chat-danger)] bg-white p-4 shadow-[var(--shadow-8)]"
      role="alert"
    >
      <div className="mb-2 flex items-start justify-between gap-2">
        <p className="text-sm font-semibold text-[var(--aura-chat-ink)]">
          오류 발생
        </p>
        <button
          type="button"
          className="rounded p-0.5 text-[var(--aura-chat-muted)] hover:bg-[#F0F0F0]"
          aria-label="닫기"
          onClick={onClose}
        >
          <X className="size-4" />
        </button>
      </div>
      <div className="mb-3 flex items-start gap-2 text-sm text-[var(--aura-chat-danger)]">
        <img src={errorUrl} alt="" className="mt-0.5 size-5 shrink-0" />
        <p className="break-words">{message}</p>
      </div>
      <div className="flex justify-end gap-2">
        <Button
          type="button"
          variant="outline"
          size="sm"
          onClick={() => void copyText(message)}
        >
          복사
        </Button>
        <Button type="button" variant="outline" size="sm" onClick={onClose}>
          닫기
        </Button>
      </div>
    </div>
  );
}
