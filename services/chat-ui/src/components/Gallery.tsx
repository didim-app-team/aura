import { Check, ChevronDown, Plus, Star } from 'lucide-react';
import { useEffect, useMemo, useRef, useState } from 'react';
import defaultCardUrl from '@/assets/icons/agent/card/default.svg';
import type { AgentSource } from '@/lib/sources';
import {
  filterAgents,
  sortAgents,
  type GalleryFilterId,
  type GallerySortId,
} from '@/lib/acl-filters';
import { Button } from '@/components/ui/button';
import { AttachmentTray } from '@/components/AttachmentTray';
import { Composer } from '@/components/Composer';
import { agentIcon, agentIconUrl } from '@/lib/agent-icon';
import { agentDisplayName, heroAgent } from '@/lib/agent-name';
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
  heroInput: string;
  onHeroInputChange: (value: string) => void;
  onHeroSend: () => void;
  /** Hero composer attachments (same upload path as the chat composer). */
  heroAttachmentNames?: string[];
  heroAttachNote?: string | null;
  onHeroAttachFiles?: (files: File[]) => void;
  onHeroRemoveAttachment?: (index: number) => void;
  onHeroClearAttachments?: () => void;
};

const FILTERS: { id: GalleryFilterId; label: string }[] = [
  { id: 'all', label: '전체' },
  { id: 'tenant', label: '전체(테넌트)' },
  { id: 'group', label: '그룹 공개' },
  { id: 'mine', label: '내가 제작' },
  { id: 'platform', label: '플랫폼' },
  { id: 'draft', label: '초안' },
];

const SORTS: { id: GallerySortId; label: string }[] = [
  { id: 'registered', label: '등록순' },
  { id: 'name', label: '이름순' },
  { id: 'favorite', label: '즐겨찾기 우선' },
];

const VISIBILITY_BADGE: Record<string, string> = {
  private: '나만',
  group: '그룹',
};

function SortMenu({
  value,
  onChange,
}: {
  value: GallerySortId;
  onChange: (v: GallerySortId) => void;
}) {
  const [open, setOpen] = useState(false);
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!open) return;
    function onDoc(e: MouseEvent) {
      if (!ref.current?.contains(e.target as Node)) setOpen(false);
    }
    document.addEventListener('mousedown', onDoc);
    return () => document.removeEventListener('mousedown', onDoc);
  }, [open]);
  const label = SORTS.find((x) => x.id === value)?.label ?? '등록순';
  return (
    <div className="relative ml-auto" ref={ref}>
      <button
        type="button"
        className="inline-flex h-8 items-center gap-1.5 rounded-md bg-[#6A6F77] px-3 text-xs font-medium text-white hover:bg-[#5B6067]"
        aria-haspopup="listbox"
        aria-expanded={open}
        aria-label="정렬"
        onClick={() => setOpen((v) => !v)}
      >
        {label}
        <ChevronDown className="size-3.5" />
      </button>
      {open ? (
        <ul
          role="listbox"
          className="absolute right-0 z-20 mt-1 w-36 rounded-lg border border-[var(--aura-chat-border)] bg-white p-1 text-sm shadow-[var(--shadow-4)]"
        >
          {SORTS.map((o) => (
            <li key={o.id}>
              <button
                type="button"
                role="option"
                aria-selected={o.id === value}
                className="flex w-full items-center justify-between rounded px-2 py-1.5 text-left hover:bg-[#F5F5F5]"
                onClick={() => {
                  onChange(o.id);
                  setOpen(false);
                }}
              >
                {o.label}
                {o.id === value ? (
                  <Check className="size-3.5 text-[var(--aura-chat-accent)]" />
                ) : null}
              </button>
            </li>
          ))}
        </ul>
      ) : null}
    </div>
  );
}

export function Gallery({
  agents,
  loaded,
  search,
  principalId,
  favorites,
  onToggleFavorite,
  onSelect,
  onCreate,
  heroInput,
  onHeroInputChange,
  onHeroSend,
  heroAttachmentNames = [],
  heroAttachNote = null,
  onHeroAttachFiles,
  onHeroRemoveAttachment = () => undefined,
  onHeroClearAttachments = () => undefined,
}: GalleryProps) {
  const [filter, setFilter] = useState<GalleryFilterId>('all');
  const [sort, setSort] = useState<GallerySortId>('registered');

  const mapped = useMemo(
    () =>
      agents.map((a) => ({
        ...a,
        visibility: a.visibility,
        ownerPrincipalId: a.ownerPrincipalId,
        goal: a.goal,
        description: a.description,
        favorite: favorites.has(a.id),
      })),
    [agents, favorites],
  );

  const filtered = useMemo(
    () =>
      sortAgents(
        filterAgents(mapped, filter, principalId, search),
        sort,
        favorites,
      ),
    [mapped, filter, principalId, search, sort, favorites],
  );

  const hero = heroAgent(agents);
  const heroTitle = hero ? agentDisplayName(hero) : 'Aura';

  return (
    <div className="h-full w-full overflow-y-auto">
      <div className="mx-auto flex w-full max-w-5xl flex-col px-4">
        <section className="mb-10 flex flex-col items-center pt-6 text-center">
          <h2 className="mb-5 text-3xl font-semibold text-[var(--aura-chat-accent)]">
            {heroTitle}
          </h2>
          <div className="w-full max-w-3xl">
            {heroAttachNote ? (
              <p className="px-2 pb-1 text-left text-xs text-[var(--aura-chat-muted)]">
                {heroAttachNote}
              </p>
            ) : null}
            <AttachmentTray
              names={heroAttachmentNames}
              onRemove={onHeroRemoveAttachment}
              onClear={onHeroClearAttachments}
              className="pb-3"
            />
            <Composer
              value={heroInput}
              busy={false}
              disabled={agents.length === 0}
              compact
              onChange={onHeroInputChange}
              onSend={onHeroSend}
              onStop={() => undefined}
              attachEnabled={agents.length > 0 && Boolean(onHeroAttachFiles)}
              onAttachFiles={onHeroAttachFiles}
              hasAttachments={heroAttachmentNames.length > 0}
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
            <SortMenu value={sort} onChange={setSort} />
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
                  <div className="relative flex h-full min-h-[150px] w-full flex-col gap-2 rounded-xl border border-transparent bg-white p-4 text-left shadow-[var(--shadow-4)] transition hover:border-[var(--aura-chat-accent)] hover:shadow-[var(--shadow-8)]">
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
                      <img src={agentIconUrl(agentIcon(a))} data-agent-icon={agentIcon(a)} alt="" className="size-10" />
                      <span className="pr-6 text-base font-semibold text-[var(--aura-chat-ink)]">
                        {agentDisplayName(a)}
                      </span>
                      {a.description || a.goal ? (
                        <span className="line-clamp-2 text-xs leading-relaxed text-[var(--aura-chat-muted)]">
                          {a.description || a.goal}
                        </span>
                      ) : null}
                    </button>
                    {a.ephemeral ||
                    (a.ownerPrincipalId === principalId &&
                      a.visibility &&
                      VISIBILITY_BADGE[a.visibility]) ? (
                      <div className="mt-auto flex flex-wrap gap-1 pt-1">
                        {a.ephemeral ? (
                          <span className="rounded bg-[#FEF3C7] px-1.5 py-0.5 text-[10px] font-medium text-[#92400E]">
                            초안
                          </span>
                        ) : null}
                        {a.ownerPrincipalId === principalId &&
                        a.visibility &&
                        VISIBILITY_BADGE[a.visibility] ? (
                          <span className="rounded bg-[#EEF1FE] px-1.5 py-0.5 text-[10px] font-medium text-[var(--aura-chat-accent)]">
                            {VISIBILITY_BADGE[a.visibility]}
                          </span>
                        ) : null}
                      </div>
                    ) : null}
                  </div>
                </li>
              ))}
            </ul>
          )}
        </section>
      </div>
    </div>
  );
}
