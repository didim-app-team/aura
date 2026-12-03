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
};

export function Composer({
  value,
  busy,
  disabled = false,
  onChange,
  onSend,
  onStop,
}: ComposerProps) {
  const canSend = !disabled && !busy && Boolean(value.trim());
  return (
    <section className="composer-press border-t border-neutral-200 bg-white/80 px-4 py-3 backdrop-blur">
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
      <div className="mt-2 flex items-center justify-end gap-2">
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
