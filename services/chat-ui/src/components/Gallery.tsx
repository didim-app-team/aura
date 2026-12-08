import { Plus, Star } from 'lucide-react';
import { useMemo, useState } from 'react';
import defaultCardUrl from '@/assets/icons/agent/card/default.svg';
import type { AgentSource } from '@/lib/sources';
import { Button } from '@/components/ui/button';
import { Composer } from '@/components/Composer';
import { cn } from '@/lib/utils';

export type GalleryProps = {
  agents: AgentSource[];
  loaded: boolean;
  search: string;
  onSelect: (agent: AgentSource) => void;
  onCreate: () => void;
  heroInput: string;
  onHeroInputChange: (value: string) => void;
  onHeroSend: () => void;
};

type FilterId = 'all' | 'draft' | 'visual';

const FILTERS: { id: FilterId; label: string }[] = [
  { id: 'all', label: '전체' },
  { id: 'visual', label: '모두 공개' },
  { id: 'visual', label: '그룹 공개' },
  { id: 'visual', label: '내가 제작' },
  { id: 'draft', label: '초안' },
];

export function Gallery({
  agents,
  loaded,
  search,
  onSelect,
  onCreate,
  heroInput,
  onHeroInputChange,
  onHeroSend,
}: GalleryProps) {
  const [filter, setFilter] = useState<FilterId>('all');
  const [activeChip, setActiveChip] = useState(0);

  const filtered = useMemo(() => {
    const needle = search.trim().toLowerCase();
    let list = agents;
    if (filter === 'draft') {
      list = list.filter((a) => a.ephemeral);
    }
    if (!needle) return list;
    return list.filter(
      (a) =>
        a.name.toLowerCase().includes(needle) ||
        a.version.toLowerCase().includes(needle),
    );
  }, [agents, search, filter]);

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
          {FILTERS.map((f, i) => (
            <button
              key={`${f.label}-${i}`}
              type="button"
              className={cn(
                'rounded-full border px-3 py-1.5 text-xs font-medium transition-colors',
                activeChip === i
                  ? 'border-[var(--aura-chat-accent)] bg-[var(--aura-chat-accent)] text-white'
                  : 'border-[var(--aura-chat-border-strong)] bg-white text-[var(--aura-chat-muted)] hover:border-[var(--aura-chat-accent)]',
              )}
              onClick={() => {
                setActiveChip(i);
                setFilter(f.id === 'draft' ? 'draft' : 'all');
              }}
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
                <button
                  type="button"
                  onClick={() => onSelect(a)}
                  className="relative flex h-full w-full flex-col gap-2 rounded-xl border border-[var(--aura-chat-border)] bg-white p-4 text-left shadow-[var(--shadow-2)] transition hover:border-[var(--aura-chat-accent)] hover:shadow-[var(--shadow-4)]"
                >
                  <Star className="absolute right-3 top-3 size-4 text-[var(--aura-chat-tertiary)]" />
                  <img
                    src={defaultCardUrl}
                    alt=""
                    className="size-10"
                  />
                  <span className="pr-6 font-medium text-[var(--aura-chat-ink)]">
                    {a.name}
                  </span>
                  <span className="line-clamp-2 text-xs text-[var(--aura-chat-muted)]">
                    {a.version}
                    {a.ephemeral ? ' · 초안' : ''}
                  </span>
                </button>
              </li>
            ))}
          </ul>
        )}
      </section>
    </div>
  );
}
