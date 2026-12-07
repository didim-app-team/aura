import { Send, Square } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Textarea } from '@/components/ui/textarea';
import { shouldSendOnEnter } from '@/lib/composer-keys';

export type ComposerProps = {
  value: string;
  busy: boolean;
  disabled?: boolean;
  onChange: (value: string) => void;
  onSend: () => void;
  onStop: () => void;
  /** cfg.reasoning options — hidden when empty */
  reasoningOptions?: string[];
  reasoning?: string;
  onReasoningChange?: (value: string) => void;
};

export function Composer({
  value,
  busy,
  disabled = false,
  onChange,
  onSend,
  onStop,
  reasoningOptions,
  reasoning,
  onReasoningChange,
}: ComposerProps) {
  const canSend = !disabled && !busy && Boolean(value.trim());
  const showReasoning = Boolean(reasoningOptions?.length);
  return (
    <section className="composer-press border-t border-[var(--aura-chat-border)] bg-[var(--aura-chat-surface)] px-4 py-3 backdrop-blur">
      <Textarea
        value={value}
        placeholder={
          disabled
            ? 'Select an active agent to chat…'
            : 'Message… (Enter to send, Shift+Enter for newline)'
        }
        className="min-h-[88px] resize-y"
        disabled={disabled}
        onChange={(e) => onChange(e.target.value)}
        onKeyDown={(e) => {
          if (!shouldSendOnEnter(e)) return;
          e.preventDefault();
          if (canSend) onSend();
        }}
      />
      <div className="mt-2 flex flex-wrap items-center justify-end gap-2">
        {showReasoning ? (
          <label className="mr-auto flex items-center gap-2 text-xs text-[var(--aura-chat-muted)]">
            Reasoning
            <select
              className="h-8 rounded-md border border-[var(--aura-chat-border)] bg-white px-2 text-sm text-[var(--aura-chat-ink)]"
              value={reasoning || reasoningOptions![0]}
              onChange={(e) => onReasoningChange?.(e.target.value)}
            >
              {reasoningOptions!.map((o) => (
                <option key={o} value={o}>
                  {o}
                </option>
              ))}
            </select>
          </label>
        ) : null}
        <Button
          type="button"
          variant="outline"
          disabled={!busy}
          onClick={onStop}
        >
          <Square className="size-3.5 fill-current" />
          Stop
        </Button>
        <Button type="button" disabled={!canSend} onClick={onSend}>
          <Send className="size-3.5" />
          Send
        </Button>
      </div>
    </section>
  );
}
