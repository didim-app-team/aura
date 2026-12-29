import { X } from 'lucide-react';
import { useEffect } from 'react';
import { AGENT_ICONS, agentIconUrl, type AgentIcon } from '@/lib/agent-icon';
import { cn } from '@/lib/utils';

/** Popup with the built-in agent icons. Stacks above the builder modal. */
export function AgentIconPicker({
  value,
  onSelect,
  onClose,
}: {
  value: AgentIcon;
  onSelect: (icon: AgentIcon) => void;
  onClose: () => void;
}) {
  useEffect(() => {
    function onKey(e: KeyboardEvent) {
      if (e.key === 'Escape') {
        e.stopPropagation();
        onClose();
      }
    }
    document.addEventListener('keydown', onKey, true);
    return () => document.removeEventListener('keydown', onKey, true);
  }, [onClose]);

  return (
    <div
      className="fixed inset-0 z-[60] flex items-center justify-center bg-black/40 p-4"
      role="presentation"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div
        className="w-full max-w-md rounded-lg bg-white p-5 shadow-[var(--shadow-16)]"
        role="dialog"
        aria-modal="true"
        aria-labelledby="agent-icon-picker-title"
      >
        <div className="flex items-start justify-between gap-3">
          <h2 id="agent-icon-picker-title" className="text-base font-semibold text-[var(--aura-chat-ink)]">
            아이콘 선택
          </h2>
          <button
            type="button"
            className="rounded p-1 text-[var(--aura-chat-muted)] hover:bg-[#F0F0F0]"
            aria-label="닫기"
            onClick={onClose}
          >
            <X className="size-4" />
          </button>
        </div>
        <div className="mt-4 grid grid-cols-4 gap-2 sm:grid-cols-5">
          {AGENT_ICONS.map(({ id, label }) => (
            <button
              key={id}
              type="button"
              aria-pressed={id === value}
              autoFocus={id === value}
              onClick={() => onSelect(id)}
              className={cn(
                'flex flex-col items-center gap-1.5 rounded-lg border px-1 py-2.5 text-xs text-[var(--aura-chat-ink)] transition hover:bg-[#F5F5F5]',
                id === value
                  ? 'border-[var(--aura-chat-accent)] bg-[#EEF1FE]'
                  : 'border-transparent',
              )}
            >
              <img src={agentIconUrl(id)} alt="" className="size-10" />
              {label}
            </button>
          ))}
        </div>
      </div>
    </div>
  );
}
