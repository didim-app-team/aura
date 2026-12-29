import { MoreHorizontal } from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import { agentIconUrl, normalizeAgentIcon } from '@/lib/agent-icon';
import homeUrl from '@/assets/icons/common/home.svg';
import symbolUrl from '@/assets/icons/agent/logo/symbol.svg';
import searchUrl from '@/assets/icons/common/input-search.svg';
import sidebarUrl from '@/assets/icons/common/sidebar.svg';
import type { ChatHistoryItem } from '@/lib/chat-history';
import { formatRelativeTime } from '@/lib/time-format';
import { cn } from '@/lib/utils';

export type AppSidebarProps = {
  search: string;
  onSearchChange: (value: string) => void;
  onLogoClick?: () => void;
  history?: ChatHistoryItem[];
  onSelectHistory?: (item: ChatHistoryItem) => void;
  onRenameHistory?: (sessionId: string, title: string) => void;
  onHideHistory?: (sessionId: string) => void;
  /** Rebuild the title/summary from the stored transcript (server LLM). */
  onResummarizeHistory?: (sessionId: string) => void;
  /** Agent slug → display name (bundle-identity.md §2.1). Defaults to the slug. */
  agentLabel?: (agentName: string) => string;
  agentIcon?: (agentName: string, agentVersion: string) => string;
};

export function AppSidebar({
  search,
  onSearchChange,
  onLogoClick,
  history = [],
  onSelectHistory,
  onRenameHistory,
  onHideHistory,
  onResummarizeHistory,
  agentLabel = (n) => n,
  agentIcon,
}: AppSidebarProps) {
  const [collapsed, setCollapsed] = useState(false);

  const filtered = history.filter((h) => {
    const needle = search.trim().toLowerCase();
    if (!needle) return true;
    return (
      h.title.toLowerCase().includes(needle) ||
      h.summary.toLowerCase().includes(needle) ||
      h.agentName.toLowerCase().includes(needle) ||
      agentLabel(h.agentName).toLowerCase().includes(needle)
    );
  });

  return (
    <aside
      className={cn(
        'flex h-full shrink-0 flex-col bg-[var(--aura-chat-sidebar)] text-white transition-[width] duration-200',
        collapsed ? 'w-20' : 'w-72',
      )}
    >
      <div
        className={cn(
          'relative flex flex-col items-center px-4 pt-5',
          collapsed ? 'gap-3 pb-4' : 'pb-5',
        )}
      >
        <button
          type="button"
          className={cn(
            'flex flex-col items-center text-center',
            collapsed
              ? 'gap-0 rounded p-1 opacity-80 hover:bg-white/10 hover:opacity-100'
              : 'mt-3 gap-2',
          )}
          onClick={onLogoClick}
          aria-label="홈"
        >
          {collapsed ? (
            <img src={homeUrl} alt="" className="size-6" />
          ) : (
            <>
              <img src={symbolUrl} alt="" className="h-12 w-12" />
              <span className="text-xl font-bold tracking-tight text-white">
                Aura
              </span>
            </>
          )}
        </button>
        <button
          type="button"
          className={cn(
            'rounded p-1 opacity-80 hover:bg-white/10 hover:opacity-100',
            collapsed ? 'order-first' : 'absolute right-3 top-3',
          )}
          aria-label={collapsed ? '사이드바 펼치기' : '사이드바 접기'}
          onClick={() => setCollapsed((c) => !c)}
        >
          <img src={sidebarUrl} alt="" className="size-6" />
        </button>
      </div>

      {!collapsed ? (
        <>
          <div className="px-3 pb-3">
            <label className="relative block">
              <img
                src={searchUrl}
                alt=""
                className="pointer-events-none absolute left-3 top-1/2 size-4 -translate-y-1/2 opacity-60 invert"
              />
              <input
                className="h-9 w-full rounded-lg border-0 bg-white/10 pl-9 pr-3 text-sm text-white placeholder:text-white/50 outline-none ring-0 focus:bg-white/15"
                placeholder="에이전트 검색"
                value={search}
                onChange={(e) => onSearchChange(e.target.value)}
              />
            </label>
          </div>

          <div className="flex min-h-0 flex-1 flex-col px-3 pb-4">
            <p className="mb-2 px-1 text-xs font-medium text-white/60">
              최근 채팅
            </p>
            {filtered.length === 0 ? (
              <div className="flex flex-1 flex-col items-center justify-center gap-2 rounded-lg px-3 py-8 text-center">
                <img
                  src={searchUrl}
                  alt=""
                  className="size-8 opacity-40 invert"
                />
                <p className="text-xs leading-relaxed text-white/50">
                  검색 결과가 없습니다.
                  <br />
                  다른 키워드로 검색해보세요
                </p>
                <p className="text-[10px] text-white/40">
                  요약 기반 이어가기 (memory)
                </p>
              </div>
            ) : (
              <ul className="flex min-h-0 flex-1 flex-col gap-0.5 overflow-y-auto">
                {filtered.map((h) => (
                  <HistoryRow
                    key={h.sessionId}
                    item={h}
                    agentLabel={agentLabel(h.agentName)}
                    icon={agentIcon?.(h.agentName, h.agentVersion)}
                    onSelect={() => onSelectHistory?.(h)}
                    onRename={
                      onRenameHistory
                        ? (title) => onRenameHistory(h.sessionId, title)
                        : undefined
                    }
                    onHide={
                      onHideHistory ? () => onHideHistory(h.sessionId) : undefined
                    }
                    onResummarize={
                      onResummarizeHistory && !h.pending
                        ? () => onResummarizeHistory(h.sessionId)
                        : undefined
                    }
                  />
                ))}
              </ul>
            )}
          </div>
        </>
      ) : null}
    </aside>
  );
}

function HistoryRow({
  item,
  agentLabel,
  icon,
  onSelect,
  onRename,
  onHide,
  onResummarize,
}: {
  item: ChatHistoryItem;
  agentLabel: string;
  icon?: string;
  onSelect: () => void;
  onRename?: (title: string) => void;
  onHide?: () => void;
  onResummarize?: () => void;
}) {
  const [menuOpen, setMenuOpen] = useState(false);
  const [editing, setEditing] = useState(false);
  const title = item.title || agentLabel || item.sessionId;
  const [draft, setDraft] = useState(title);
  const rowRef = useRef<HTMLLIElement>(null);

  useEffect(() => {
    if (!menuOpen) return;
    function onDoc(e: MouseEvent) {
      if (!rowRef.current?.contains(e.target as Node)) setMenuOpen(false);
    }
    document.addEventListener('mousedown', onDoc);
    return () => document.removeEventListener('mousedown', onDoc);
  }, [menuOpen]);

  function commit() {
    const next = draft.trim();
    setEditing(false);
    if (next && next !== title) onRename?.(next);
  }

  const hasMenu = Boolean(onRename || onHide || onResummarize);

  return (
    <li ref={rowRef} className="group relative">
      {editing ? (
        <div className="flex items-center gap-2.5 rounded-lg bg-white/10 px-2 py-2">
          <HistoryAvatar icon={icon} />
          <input
            autoFocus
            className="h-7 min-w-0 flex-1 rounded border border-white/20 bg-transparent px-2 text-sm text-white outline-none focus:border-white/50"
            value={draft}
            aria-label="채팅 이름"
            onChange={(e) => setDraft(e.target.value)}
            onBlur={commit}
            onKeyDown={(e) => {
              if (e.key === 'Enter') {
                e.preventDefault();
                commit();
              } else if (e.key === 'Escape') {
                setDraft(title);
                setEditing(false);
              }
            }}
          />
        </div>
      ) : (
        <button
          type="button"
          className="flex w-full items-center gap-2.5 rounded-lg px-2 py-2 text-left hover:bg-white/10"
          onClick={onSelect}
        >
          <HistoryAvatar icon={icon} />
          <span className="min-w-0 flex-1">
            <span className={cn('block truncate text-sm font-medium text-white', hasMenu && 'pr-5')}>
              {title}
            </span>
            <span className="mt-0.5 flex items-center justify-between gap-2 text-[11px] text-white/50">
              <span className="truncate">{agentLabel}</span>
              <span className="shrink-0">{formatRelativeTime(item.updatedAt)}</span>
            </span>
          </span>
        </button>
      )}
      {hasMenu && !editing ? (
        <button
          type="button"
          className={cn(
            'absolute right-1.5 top-1.5 rounded p-1 text-white/60 hover:bg-white/15 hover:text-white',
            menuOpen ? 'opacity-100' : 'opacity-0 focus:opacity-100 group-hover:opacity-100',
          )}
          aria-label="채팅 메뉴"
          aria-expanded={menuOpen}
          onClick={() => setMenuOpen((v) => !v)}
        >
          <MoreHorizontal className="size-4" />
        </button>
      ) : null}
      {menuOpen ? (
        <div className="absolute right-1 top-8 z-20 w-36 rounded-lg border border-white/10 bg-[#3A3F44] p-1 text-sm shadow-[var(--shadow-8)]">
          {onRename ? (
            <button
              type="button"
              className="w-full rounded px-2 py-1.5 text-left text-white hover:bg-white/10"
              onClick={() => {
                setMenuOpen(false);
                setDraft(title);
                setEditing(true);
              }}
            >
              이름 바꾸기
            </button>
          ) : null}
          {onResummarize ? (
            <button
              type="button"
              className="w-full rounded px-2 py-1.5 text-left text-white hover:bg-white/10"
              onClick={() => {
                setMenuOpen(false);
                onResummarize();
              }}
            >
              제목 다시 만들기
            </button>
          ) : null}
          {onHide ? (
            <button
              type="button"
              className="w-full rounded px-2 py-1.5 text-left text-[#FCA5A5] hover:bg-white/10"
              onClick={() => {
                setMenuOpen(false);
                onHide();
              }}
            >
              숨기기
            </button>
          ) : null}
        </div>
      ) : null}
    </li>
  );
}

function HistoryAvatar({ icon }: { icon?: string }) {
  return (
    <span className="flex size-8 shrink-0 items-center justify-center rounded-full bg-white/10">
      <img src={agentIconUrl(icon)} data-agent-icon={normalizeAgentIcon(icon)} alt="" className="size-5" />
    </span>
  );
}
