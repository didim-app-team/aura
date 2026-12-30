import { ArrowUp, Paperclip, Square } from 'lucide-react';
import type { Ref } from 'react';
import { shouldSendOnEnter } from '@/lib/composer-keys';
import { cn } from '@/lib/utils';

export type ComposerProps = {
  value: string;
  busy: boolean;
  disabled?: boolean;
  compact?: boolean;
  onChange: (value: string) => void;
  onSend: () => void;
  onStop: () => void;
  /** cfg.reasoning options — hidden when empty */
  reasoningOptions?: string[];
  reasoning?: string;
  onReasoningChange?: (value: string) => void;
  /** When set, paperclip is enabled and files are passed here */
  onAttachFiles?: (files: File[]) => void;
  attachEnabled?: boolean;
  /** Allow send with attachments even if text empty */
  hasAttachments?: boolean;
  inputRef?: Ref<HTMLTextAreaElement>;
};

export function Composer({
  value,
  busy,
  disabled = false,
  compact = false,
  onChange,
  onSend,
  onStop,
  reasoningOptions,
  reasoning,
  onReasoningChange,
  onAttachFiles,
  attachEnabled = false,
  hasAttachments = false,
  inputRef,
}: ComposerProps) {
  const canSend =
    !disabled && !busy && (Boolean(value.trim()) || hasAttachments);
  const showReasoning = Boolean(reasoningOptions?.length);

  return (
    <section
      className={cn(
        'composer-press rounded-xl border border-[var(--aura-chat-border-strong)] bg-white shadow-[var(--shadow-2)]',
        compact ? 'px-3 py-2' : 'px-3 py-2.5',
      )}
    >
      <div className="flex items-end gap-2">
        {attachEnabled ? (
          <label className="mb-1 cursor-pointer rounded p-1.5 text-[var(--aura-chat-muted)] hover:bg-[#F0F0F0]">
            <Paperclip className="size-4" />
            <input
              type="file"
              className="hidden"
              multiple
              aria-label="파일 첨부"
              onChange={(e) => {
                const list = e.target.files;
                if (!list?.length) return;
                onAttachFiles?.(Array.from(list));
                e.target.value = '';
              }}
            />
          </label>
        ) : (
          <button
            type="button"
            disabled
            className="mb-1 rounded p-1.5 text-[var(--aura-chat-tertiary)]"
            aria-label="첨부 (비활성)"
            title="첨부 비활성"
          >
            <Paperclip className="size-4" />
          </button>
        )}
        <textarea
          ref={inputRef}
          value={value}
          placeholder={
            disabled
              ? '에이전트를 선택한 뒤 메시지를 입력하세요'
              : '메시지를 입력하세요...'
          }
          rows={compact ? 1 : 2}
          disabled={disabled}
          className={cn(
            'min-h-[40px] flex-1 resize-none border-0 bg-transparent py-2 text-sm text-[var(--aura-chat-ink)] outline-none placeholder:text-[var(--aura-chat-tertiary)]',
            compact ? 'max-h-24' : 'max-h-40',
          )}
          onChange={(e) => onChange(e.target.value)}
          onKeyDown={(e) => {
            if (!shouldSendOnEnter(e)) return;
            e.preventDefault();
            if (canSend) onSend();
          }}
        />
        <div className="mb-0.5 flex shrink-0 items-center gap-1.5">
          {showReasoning ? (
            <select
              className="h-8 max-w-[7rem] rounded-md border border-[var(--aura-chat-border)] bg-white px-2 text-xs text-[var(--aura-chat-ink)]"
              value={reasoning || reasoningOptions![0]}
              onChange={(e) => onReasoningChange?.(e.target.value)}
              aria-label="추론"
            >
              {reasoningOptions!.map((o) => (
                <option key={o} value={o}>
                  {o === reasoningOptions![0] ? '자동' : o}
                </option>
              ))}
            </select>
          ) : (
            <span className="hidden text-xs text-[var(--aura-chat-tertiary)] sm:inline">
              자동
            </span>
          )}
          {busy ? (
            <button
              type="button"
              className="flex size-8 items-center justify-center rounded-full bg-[var(--aura-chat-ink)] text-white transition-colors hover:bg-black"
              onClick={onStop}
              aria-label="중지"
              title="중지"
            >
              <Square className="size-3 fill-current" />
            </button>
          ) : (
            <button
              type="button"
              className={cn(
                'flex size-8 items-center justify-center rounded-full transition-colors',
                canSend
                  ? 'bg-[var(--aura-chat-accent)] text-white hover:bg-[var(--aura-chat-accent-hover)] active:bg-[var(--aura-chat-accent-press)]'
                  : 'cursor-not-allowed bg-[#E9EAEE] text-[var(--aura-chat-tertiary)]',
              )}
              disabled={!canSend}
              onClick={onSend}
              aria-label="전송"
              title="전송"
            >
              <ArrowUp className="size-4" strokeWidth={2.5} />
            </button>
          )}
        </div>
      </div>
    </section>
  );
}
