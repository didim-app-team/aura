import { useState } from 'react';
import symbolUrl from '@/assets/icons/agent/logo/symbol.svg';
import searchUrl from '@/assets/icons/common/input-search.svg';
import sidebarUrl from '@/assets/icons/common/sidebar.svg';
import type { ChatHistoryItem } from '@/lib/chat-history';
import { cn } from '@/lib/utils';

export type AppSidebarProps = {
  search: string;
  onSearchChange: (value: string) => void;
  onLogoClick?: () => void;
  history?: ChatHistoryItem[];
  onSelectHistory?: (item: ChatHistoryItem) => void;
  onRenameHistory?: (sessionId: string, title: string) => void;
  onHideHistory?: (sessionId: string) => void;
};

export function AppSidebar({
  search,
  onSearchChange,
  onLogoClick,
  history = [],
  onSelectHistory,
  onRenameHistory,
  onHideHistory,
}: AppSidebarProps) {
  const [collapsed, setCollapsed] = useState(false);

  const filtered = history.filter((h) => {
    const needle = search.trim().toLowerCase();
    if (!needle) return true;
    return (
      h.title.toLowerCase().includes(needle) ||
      h.summary.toLowerCase().includes(needle) ||
      h.agentName.toLowerCase().includes(needle)
    );
  });

  return (
    <aside
      className={cn(
        'flex h-full shrink-0 flex-col bg-[var(--aura-chat-sidebar)] text-white transition-[width] duration-200',
        collapsed ? 'w-20' : 'w-72',
      )}
    >
      <div className="flex items-start justify-between gap-2 px-4 pb-2 pt-5">
        <button
          type="button"
          className="flex min-w-0 flex-col items-start gap-2 text-left"
          onClick={onLogoClick}
        >
          <img src={symbolUrl} alt="" className="h-7 w-7" />
          {!collapsed ? (
            <span className="text-sm font-semibold tracking-tight text-white">
              Aura
            </span>
          ) : null}
        </button>
        <button
          type="button"
          className="mt-0.5 rounded p-1 opacity-80 hover:bg-white/10 hover:opacity-100"
          aria-label={collapsed ? '사이드바 펼치기' : '사이드바 접기'}
          onClick={() => setCollapsed((c) => !c)}
        >
          <img src={sidebarUrl} alt="" className="size-4 invert" />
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
              <ul className="flex min-h-0 flex-1 flex-col gap-1 overflow-y-auto">
                {filtered.map((h) => (
                  <li key={h.sessionId}>
                    <button
                      type="button"
                      className="w-full rounded-lg px-2 py-2 text-left hover:bg-white/10"
                      onClick={() => onSelectHistory?.(h)}
                      onContextMenu={(e) => {
                        e.preventDefault();
                        const next = window.prompt('이름 바꾸기', h.title);
                        if (next != null && next.trim()) {
                          onRenameHistory?.(h.sessionId, next.trim());
                        }
                      }}
                    >
                      <div className="truncate text-sm text-white">
                        {h.title || h.agentName || h.sessionId}
                      </div>
                      <div className="truncate text-[11px] text-white/50">
                        {h.summary || h.agentName}
                      </div>
                    </button>
                    {onHideHistory ? (
                      <button
                        type="button"
                        className="px-2 text-[10px] text-white/40 hover:text-white/70"
                        onClick={() => onHideHistory(h.sessionId)}
                      >
                        숨기기
                      </button>
                    ) : null}
                  </li>
                ))}
              </ul>
            )}
          </div>
        </>
      ) : null}
    </aside>
  );
}
