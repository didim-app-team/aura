import { useEffect, useRef, useState } from 'react';
import { EllipsisVertical, LogOut, Plus, Settings, Star, User } from 'lucide-react';
import bellUrl from '@/assets/icons/header/bell.svg';
import { Button } from '@/components/ui/button';

/** Chat-view agent actions behind the ⋮ next to the title. */
export type AgentMenu = {
  favorite: boolean;
  onToggleFavorite: () => void;
  onOpenSettings: () => void;
};

export type AppHeaderProps = {
  title?: string;
  agentMenu?: AgentMenu;
  displayName?: string;
  groups?: Array<{ id: string; name: string }>;
  onNewChat?: () => void;
  onOpenSettings?: () => void;
  onChangePassword?: () => void;
  onManageSecrets?: () => void;
  onLogout?: () => void;
  onRenameDisplayName?: (name: string) => void;
};

export function AppHeader({
  title,
  agentMenu,
  displayName,
  groups = [],
  onNewChat,
  onOpenSettings,
  onChangePassword,
  onManageSecrets,
  onLogout,
  onRenameDisplayName,
}: AppHeaderProps) {
  const [open, setOpen] = useState(false);
  const [editing, setEditing] = useState(false);
  const [nameDraft, setNameDraft] = useState(displayName || '');
  const menuRef = useRef<HTMLDivElement>(null);
  const [agentOpen, setAgentOpen] = useState(false);
  const agentMenuRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!agentOpen) return;
    function onDoc(e: MouseEvent) {
      if (!agentMenuRef.current?.contains(e.target as Node)) setAgentOpen(false);
    }
    document.addEventListener('mousedown', onDoc);
    return () => document.removeEventListener('mousedown', onDoc);
  }, [agentOpen]);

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
      <div className="flex min-w-0 flex-1 items-center gap-2">
        {title ? (
          <h1 className="truncate text-base font-semibold text-[var(--aura-chat-ink)]">
            {title}
          </h1>
        ) : null}
        {agentMenu ? (
          <div className="relative" ref={agentMenuRef}>
            <button
              type="button"
              className="rounded-md p-1 text-[var(--aura-chat-muted)] hover:bg-[#F0F0F0] hover:text-[var(--aura-chat-ink)]"
              aria-label="에이전트 메뉴"
              aria-expanded={agentOpen}
              onClick={() => setAgentOpen((v) => !v)}
            >
              <EllipsisVertical className="size-4" />
            </button>
            {agentOpen ? (
              <div className="absolute left-0 z-30 mt-1 w-44 rounded-lg border border-[var(--aura-chat-border)] bg-white p-1 shadow-[var(--shadow-4)]">
                <button
                  type="button"
                  className="flex w-full items-center gap-2 rounded px-2 py-1.5 text-left text-sm hover:bg-[#F5F5F5]"
                  onClick={() => {
                    setAgentOpen(false);
                    agentMenu.onOpenSettings();
                  }}
                >
                  <Settings className="size-3.5 text-[var(--aura-chat-muted)]" />
                  에이전트 설정
                </button>
                <button
                  type="button"
                  className="flex w-full items-center gap-2 rounded px-2 py-1.5 text-left text-sm hover:bg-[#F5F5F5]"
                  onClick={() => {
                    setAgentOpen(false);
                    agentMenu.onToggleFavorite();
                  }}
                >
                  <Star
                    className={
                      agentMenu.favorite
                        ? 'size-3.5 fill-[var(--aura-chat-accent)] text-[var(--aura-chat-accent)]'
                        : 'size-3.5 text-[var(--aura-chat-muted)]'
                    }
                  />
                  {agentMenu.favorite ? '즐겨찾기 해제' : '즐겨찾기 추가'}
                </button>
              </div>
            ) : null}
          </div>
        ) : null}
        {onNewChat ? (
          <Button
            type="button"
            size="sm"
            variant="outline"
            className="ml-2 shrink-0 border-[var(--aura-chat-accent)] text-[var(--aura-chat-accent)] hover:bg-[#EEF1FE]"
            onClick={onNewChat}
          >
            <Plus className="size-3.5" />
            새 채팅하기
          </Button>
        ) : null}
      </div>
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
            {onManageSecrets ? (
              <button
                type="button"
                className="mt-1 w-full rounded px-2 py-1.5 text-left text-sm hover:bg-[#F5F5F5]"
                onClick={() => {
                  setOpen(false);
                  onManageSecrets();
                }}
              >
                시크릿 관리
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
