import { MessageSquarePlus, Plus, Search, Settings } from 'lucide-react';
import { useMemo, useState } from 'react';
import type { AgentSource } from '@/lib/sources';
import { Button } from '@/components/ui/button';
import { cn } from '@/lib/utils';

export type GalleryProps = {
  agents: AgentSource[];
  loaded: boolean;
  onSelect: (agent: AgentSource) => void;
  onCreate: () => void;
  onOpenSettings: () => void;
};

export function Gallery({
  agents,
  loaded,
  onSelect,
  onCreate,
  onOpenSettings,
}: GalleryProps) {
  const [q, setQ] = useState('');
  const filtered = useMemo(() => {
    const needle = q.trim().toLowerCase();
    if (!needle) return agents;
    return agents.filter(
      (a) =>
        a.name.toLowerCase().includes(needle) ||
        a.version.toLowerCase().includes(needle),
    );
  }, [agents, q]);

  return (
    <div className="flex min-h-screen flex-col bg-[var(--aura-chat-bg)]">
      <header className="flex flex-wrap items-center gap-3 border-b border-[var(--aura-chat-border)] bg-[var(--aura-chat-surface)] px-4 py-3">
        <div className="min-w-0 flex-1">
          <h1 className="font-[family-name:var(--font-display)] text-xl font-semibold tracking-tight text-[var(--aura-chat-ink)]">
            Aura Chat
          </h1>
          <p className="text-xs text-[var(--aura-chat-muted)]">
            Agents · Gateway AG-UI
          </p>
        </div>
        <Button type="button" size="sm" onClick={onCreate}>
          <Plus className="size-3.5" />
          Create agent
        </Button>
        <Button
          type="button"
          variant="ghost"
          size="sm"
          onClick={onOpenSettings}
        >
          <Settings className="size-3.5" />
          Settings
        </Button>
      </header>

      <main className="mx-auto w-full max-w-5xl flex-1 px-4 py-6">
        <label className="relative mb-6 block">
          <Search className="pointer-events-none absolute left-3 top-1/2 size-4 -translate-y-1/2 text-[var(--aura-chat-muted)]" />
          <input
            className="h-11 w-full rounded-lg border border-[var(--aura-chat-border)] bg-white pl-10 pr-3 text-sm text-[var(--aura-chat-ink)] outline-none ring-[var(--aura-chat-accent)] focus:ring-2"
            placeholder="Search agents…"
            value={q}
            onChange={(e) => setQ(e.target.value)}
          />
        </label>

        {!loaded ? (
          <p className="text-sm text-[var(--aura-chat-muted)]">Loading agents…</p>
        ) : filtered.length === 0 ? (
          <div className="flex flex-col items-center gap-3 py-16 text-center">
            <MessageSquarePlus className="size-10 text-[var(--aura-chat-accent)]" />
            <p className="text-sm text-[var(--aura-chat-muted)]">
              {agents.length === 0
                ? 'No published agents yet. Create one to start.'
                : 'No agents match your search.'}
            </p>
            {agents.length === 0 ? (
              <Button type="button" onClick={onCreate}>
                Create agent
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
                  className={cn(
                    'flex h-full w-full flex-col gap-2 rounded-xl border border-[var(--aura-chat-border)] bg-white p-4 text-left transition hover:border-[var(--aura-chat-accent)] hover:shadow-sm',
                  )}
                >
                  <span className="font-medium text-[var(--aura-chat-ink)]">
                    {a.name}
                  </span>
                  <span className="text-xs text-[var(--aura-chat-muted)]">
                    {a.version}
                  </span>
                </button>
              </li>
            ))}
          </ul>
        )}
      </main>
    </div>
  );
}
