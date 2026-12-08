import { Plus } from 'lucide-react';
import bellUrl from '@/assets/icons/header/bell.svg';
import userUrl from '@/assets/icons/common/user.svg';
import { Button } from '@/components/ui/button';

export type AppHeaderProps = {
  title?: string;
  onNewChat?: () => void;
  onOpenSettings?: () => void;
};

export function AppHeader({
  title,
  onNewChat,
  onOpenSettings,
}: AppHeaderProps) {
  return (
    <header
      className="flex shrink-0 items-center gap-3 border-b border-[var(--aura-chat-border)] bg-[var(--aura-chat-surface)] px-4"
      style={{ height: 'var(--aura-chat-header-h)' }}
    >
      <div className="min-w-0 flex-1">
        {title ? (
          <h1 className="truncate text-base font-semibold text-[var(--aura-chat-ink)]">
            {title}
          </h1>
        ) : null}
      </div>
      {onNewChat ? (
        <Button type="button" size="sm" onClick={onNewChat}>
          <Plus className="size-3.5" />
          새 채팅하기
        </Button>
      ) : null}
      <button
        type="button"
        className="rounded-full p-2 opacity-70 hover:bg-[#F0F0F0] hover:opacity-100"
        aria-label="알림"
        tabIndex={-1}
      >
        <img src={bellUrl} alt="" className="size-5" />
      </button>
      {onOpenSettings ? (
        <button
          type="button"
          className="rounded-full p-1.5 hover:bg-[#F0F0F0]"
          aria-label="설정"
          onClick={onOpenSettings}
        >
          <img src={userUrl} alt="" className="size-7" />
        </button>
      ) : null}
    </header>
  );
}
