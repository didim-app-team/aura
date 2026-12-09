import { useEffect, useRef, useState } from 'react';
import { LogOut, Plus, User } from 'lucide-react';
import bellUrl from '@/assets/icons/header/bell.svg';
import { Button } from '@/components/ui/button';

export type AppHeaderProps = {
  title?: string;
  displayName?: string;
  groups?: Array<{ id: string; name: string }>;
  onNewChat?: () => void;
  onOpenSettings?: () => void;
  onChangePassword?: () => void;
  onLogout?: () => void;
  onRenameDisplayName?: (name: string) => void;
};

export function AppHeader({
  title,
  displayName,
  groups = [],
  onNewChat,
  onOpenSettings,
  onChangePassword,
  onLogout,
  onRenameDisplayName,
}: AppHeaderProps) {
  const [open, setOpen] = useState(false);
  const [editing, setEditing] = useState(false);
  const [nameDraft, setNameDraft] = useState(displayName || '');
  const menuRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    setNameDraft(displayName || '');
  }, [displayName]);

  useEffect(() => {
    if (!open) return;
    function onDoc(e: MouseEvent) {
      if (!menuRef.current?.contains(e.target as Node)) setOpen(false);
    }
    document.addEventListener('mousedown', onDoc);
    return () => document.removeEventListener('mousedown', onDoc);
  }, [open]);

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
        className="rounded-full p-2 opacity-40"
        aria-label="알림"
        tabIndex={-1}
        title="알림 (후속)"
      >
        <img src={bellUrl} alt="" className="size-5" />
      </button>
      <div className="relative" ref={menuRef}>
        <button
          type="button"
          className="flex items-center gap-2 rounded-full p-1.5 hover:bg-[#F0F0F0]"
          aria-label="유저 메뉴"
          aria-expanded={open}
          onClick={() => setOpen((v) => !v)}
        >
          <User className="size-5 text-[var(--aura-chat-muted)]" />
          {displayName ? (
            <span className="hidden max-w-[8rem] truncate text-xs text-[var(--aura-chat-ink)] sm:inline">
              {displayName}
            </span>
          ) : null}
        </button>
        {open ? (
          <div className="absolute right-0 z-30 mt-1 w-56 rounded-lg border border-[var(--aura-chat-border)] bg-white p-2 shadow-[var(--shadow-4)]">
            <div className="px-2 py-1.5 text-xs text-[var(--aura-chat-muted)]">
              프로필
            </div>
            {editing ? (
              <form
                className="flex gap-1 px-1 pb-2"
                onSubmit={(e) => {
                  e.preventDefault();
                  const n = nameDraft.trim();
                  if (n) onRenameDisplayName?.(n);
                  setEditing(false);
                }}
              >
                <input
                  className="min-w-0 flex-1 rounded border border-[var(--aura-chat-border)] px-2 py-1 text-xs"
                  value={nameDraft}
                  onChange={(e) => setNameDraft(e.target.value)}
                  aria-label="표시 이름"
                />
                <Button type="submit" size="sm">
                  저장
                </Button>
              </form>
            ) : (
              <button
                type="button"
                className="w-full rounded px-2 py-1.5 text-left text-sm hover:bg-[#F5F5F5]"
                onClick={() => setEditing(true)}
              >
                {displayName || '이름 설정'}
              </button>
            )}
            {groups.length > 0 ? (
              <div className="mt-1 border-t border-[var(--aura-chat-border)] px-2 py-1.5">
                <div className="text-[10px] uppercase text-[var(--aura-chat-tertiary)]">
                  내 그룹
                </div>
                <ul className="mt-1 space-y-0.5 text-xs text-[var(--aura-chat-ink)]">
                  {groups.map((g) => (
                    <li key={g.id}>{g.name}</li>
                  ))}
                </ul>
              </div>
            ) : null}
            {onOpenSettings ? (
              <button
                type="button"
                className="mt-1 w-full rounded px-2 py-1.5 text-left text-sm hover:bg-[#F5F5F5]"
                onClick={() => {
                  setOpen(false);
                  onOpenSettings();
                }}
              >
                설정
              </button>
            ) : null}
            {onChangePassword ? (
              <button
                type="button"
                className="mt-1 w-full rounded px-2 py-1.5 text-left text-sm hover:bg-[#F5F5F5]"
                onClick={() => {
                  setOpen(false);
                  onChangePassword();
                }}
              >
                비밀번호 변경
              </button>
            ) : null}
            {onLogout ? (
              <button
                type="button"
                className="mt-1 flex w-full items-center gap-2 rounded px-2 py-1.5 text-left text-sm text-[var(--aura-chat-danger)] hover:bg-[#FEE2E2]"
                onClick={() => {
                  setOpen(false);
                  onLogout();
                }}
              >
                <LogOut className="size-3.5" />
                로그아웃
              </button>
            ) : null}
          </div>
        ) : null}
      </div>
    </header>
  );
}
