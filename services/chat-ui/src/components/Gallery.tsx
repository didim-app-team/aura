import { Plus, Star } from 'lucide-react';
import { useMemo, useState } from 'react';
import defaultCardUrl from '@/assets/icons/agent/card/default.svg';
import type { AgentSource } from '@/lib/sources';
import {
  filterAgents,
  type GalleryFilterId,
} from '@/lib/acl-filters';
import { Button } from '@/components/ui/button';
import { Composer } from '@/components/Composer';
import { cn } from '@/lib/utils';

export type GalleryProps = {
  agents: AgentSource[];
  loaded: boolean;
  search: string;
  principalId: string;
  favorites: Set<string>;
  onToggleFavorite: (agentId: string) => void;
  onSelect: (agent: AgentSource) => void;
  onCreate: () => void;
  onSetVisibility?: (
    agent: AgentSource,
    visibility: 'private' | 'group' | 'tenant',
  ) => void;
  onRetire?: (agent: AgentSource) => void;
  heroInput: string;
  onHeroInputChange: (value: string) => void;
  onHeroSend: () => void;
};

const FILTERS: { id: GalleryFilterId; label: string }[] = [
  { id: 'all', label: '전체' },
  { id: 'tenant', label: '전체(테넌트)' },
  { id: 'group', label: '그룹 공개' },
  { id: 'mine', label: '내가 제작' },
  { id: 'platform', label: '플랫폼' },
  { id: 'draft', label: '초안' },
];

export function Gallery({
  agents,
  loaded,
  search,
  principalId,
  favorites,
  onToggleFavorite,
  onSelect,
  onCreate,
  onSetVisibility,
  onRetire,
  heroInput,
  onHeroInputChange,
  onHeroSend,
}: GalleryProps) {
  const [filter, setFilter] = useState<GalleryFilterId>('all');

  const mapped = useMemo(
    () =>
      agents.map((a) => ({
        ...a,
        visibility: a.visibility,
        ownerPrincipalId: a.ownerPrincipalId,
        goal: a.goal,
        favorite: favorites.has(a.id),
      })),
    [agents, favorites],
  );

  const filtered = useMemo(
    () => filterAgents(mapped, filter, principalId, search),
    [mapped, filter, principalId, search],
  );

  const heroTitle = agents[0]?.name || 'Aura';

  return (
    <div className="mx-auto flex h-full w-full max-w-5xl flex-col overflow-y-auto">
      <section className="mb-10 flex flex-col items-center pt-6 text-center">
        <h2 className="mb-5 text-3xl font-semibold text-[var(--aura-chat-accent)]">
          {heroTitle}
        </h2>
        <div className="w-full max-w-3xl">
          <Composer
            value={heroInput}
            busy={false}
            disabled={agents.length === 0}
            compact
            onChange={onHeroInputChange}
            onSend={onHeroSend}
            onStop={() => undefined}
          />
        </div>
      </section>

      <section>
        <div className="mb-4 flex flex-wrap items-end justify-between gap-3">
          <div>
            <h3 className="text-lg font-semibold text-[var(--aura-chat-ink)]">
              에이전트
            </h3>
            <p className="mt-1 text-sm text-[var(--aura-chat-muted)]">
              생산성 향상을 위해 맞춤형 에이전트를 찾고 만들어보세요
            </p>
          </div>
          <Button type="button" onClick={onCreate}>
            <Plus className="size-3.5" />
            에이전트 만들기
          </Button>
        </div>

        <div className="mb-4 flex flex-wrap items-center gap-2">
          {FILTERS.map((f) => (
            <button
              key={f.id}
              type="button"
              className={cn(
                'rounded-full border px-3 py-1.5 text-xs font-medium transition-colors',
                filter === f.id
                  ? 'border-[var(--aura-chat-accent)] bg-[var(--aura-chat-accent)] text-white'
                  : 'border-[var(--aura-chat-border-strong)] bg-white text-[var(--aura-chat-muted)] hover:border-[var(--aura-chat-accent)]',
              )}
              onClick={() => setFilter(f.id)}
            >
              {f.label}
            </button>
          ))}
          <div className="ml-auto text-xs text-[var(--aura-chat-muted)]">
            등록순
          </div>
        </div>

        {!loaded ? (
          <p className="text-sm text-[var(--aura-chat-muted)]">
            에이전트를 불러오는 중…
          </p>
        ) : filtered.length === 0 ? (
          <div className="flex flex-col items-center gap-3 py-16 text-center">
            <img src={defaultCardUrl} alt="" className="size-12 opacity-70" />
            <p className="text-sm text-[var(--aura-chat-muted)]">
              {agents.length === 0
                ? '게시된 에이전트가 없습니다. 새 에이전트를 만들어 보세요.'
                : '검색 결과가 없습니다. 다른 키워드로 검색해보세요'}
            </p>
            {agents.length === 0 ? (
              <Button type="button" onClick={onCreate}>
                <Plus className="size-3.5" />
                에이전트 만들기
              </Button>
            ) : null}
          </div>
        ) : (
          <ul className="grid gap-3 sm:grid-cols-2 lg:grid-cols-3">
            {filtered.map((a) => (
              <li key={a.id}>
                <div className="relative flex h-full w-full flex-col gap-2 rounded-xl border border-[var(--aura-chat-border)] bg-white p-4 text-left shadow-[var(--shadow-2)] transition hover:border-[var(--aura-chat-accent)] hover:shadow-[var(--shadow-4)]">
                  <button
                    type="button"
                    className="absolute right-3 top-3 rounded p-0.5"
                    aria-label="즐겨찾기"
                    onClick={(e) => {
                      e.stopPropagation();
                      onToggleFavorite(a.id);
                    }}
                  >
                    <Star
                      className={cn(
                        'size-4',
                        favorites.has(a.id)
                          ? 'fill-[var(--aura-chat-accent)] text-[var(--aura-chat-accent)]'
                          : 'text-[var(--aura-chat-tertiary)]',
                      )}
                    />
                  </button>
                  <button
                    type="button"
                    className="flex flex-col gap-2 text-left"
                    onClick={() => {
                      const src = agents.find((x) => x.id === a.id);
                      if (src) onSelect(src);
                    }}
                  >
                    <img src={defaultCardUrl} alt="" className="size-10" />
                    <span className="pr-6 font-medium text-[var(--aura-chat-ink)]">
                      {a.name}
                    </span>
                    <span className="line-clamp-2 text-xs text-[var(--aura-chat-muted)]">
                      {a.goal || a.version}
                      {a.ephemeral ? ' · 초안' : ''}
                    </span>
                  </button>
                  {a.ownerPrincipalId === principalId ? (
                    <div className="mt-auto flex items-center gap-2 pt-1">
                      <select
                        className="h-7 flex-1 rounded border border-[var(--aura-chat-border)] bg-white px-1 text-[11px]"
                        aria-label="공개범위"
                        value={
                          a.visibility === 'public' || a.visibility === 'tenant'
                            ? 'tenant'
                            : a.visibility || 'private'
                        }
                        onClick={(e) => e.stopPropagation()}
                        onChange={(e) => {
                          const src = agents.find((x) => x.id === a.id);
                          if (!src) return;
                          onSetVisibility?.(
                            src,
                            e.target.value as 'private' | 'group' | 'tenant',
                          );
                        }}
                      >
                        <option value="private">나만</option>
                        <option value="group">그룹</option>
                        <option value="tenant">전체(테넌트)</option>
                      </select>
                      <button
                        type="button"
                        className="rounded px-2 py-1 text-[11px] text-[var(--aura-chat-danger)] hover:bg-[#FEE2E2]"
                        onClick={(e) => {
                          e.stopPropagation();
                          const src = agents.find((x) => x.id === a.id);
                          if (src) onRetire?.(src);
                        }}
                      >
                        폐기
                      </button>
                    </div>
                  ) : null}
                </div>
              </li>
            ))}
          </ul>
        )}
      </section>
    </div>
  );
}
