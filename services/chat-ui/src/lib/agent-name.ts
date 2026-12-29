/**
 * Agent identifier vs display name — deploy/docs/bundle-identity.md §2.1.
 *
 * `source_meta.name` is the bundle's lineage key (one owner per tenant+name), so the
 * builder generates a slug; the user's free-text name lives in `config.display_name`.
 */
import { newId } from './id';

const MAX_STEM = 40;

/** `<ascii stem>-<8 hex>` · `agent-<8 hex>` when no ASCII is left. */
export function agentSlug(displayName: string, random: string = newId()): string {
  const suffix = random.replace(/[^0-9a-f]/gi, '').toLowerCase().slice(0, 8).padEnd(8, '0');
  const stem = displayName
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .slice(0, MAX_STEM + 2)
    .replace(/^-+|-+$/g, '')
    .slice(0, MAX_STEM)
    .replace(/-+$/g, '');
  return `${stem || 'agent'}-${suffix}`;
}

type Named = { name: string; displayName?: string; config?: Record<string, unknown> };

/** What the user sees: `display_name ?? name`. List rows carry it top-level (no config). */
export function agentDisplayName(src: Named): string {
  const d = src.config?.display_name;
  if (typeof d === 'string' && d.trim()) return d.trim();
  return src.displayName?.trim() || src.name;
}

/** Label lookup for places that only keep the agent name (History). First match wins. */
export function agentLabelByName(sources: Named[]): (name: string) => string {
  const map = new Map<string, string>();
  for (const s of sources) if (!map.has(s.name)) map.set(s.name, agentDisplayName(s));
  return (name) => map.get(name) ?? name;
}

type Registered = { id: string; createdAt?: string; registeredAt?: string; ephemeral?: boolean };

function createdMs(a: Registered): number {
  const at = a.registeredAt ?? a.createdAt;
  const t = at ? Date.parse(at) : NaN;
  return Number.isFinite(t) ? t : Number.POSITIVE_INFINITY;
}

/** Oldest registration first; rows without a time keep their input order after timed ones. */
export function byRegistered<T extends Registered>(list: T[]): T[] {
  return list
    .map((a, i) => ({ a, i, t: createdMs(a) }))
    .sort((x, y) => (x.t === y.t ? x.i - y.i : x.t < y.t ? -1 : 1))
    .map((x) => x.a);
}

/**
 * Gallery hero (main) agent = the first registered (deployed) agent the caller can see.
 * Drafts (ephemeral) only when nothing else exists — chat-ui.md "갤러리 히어로".
 */
export function heroAgent<T extends Registered>(list: T[]): T | undefined {
  const published = list.filter((a) => a.ephemeral !== true);
  return byRegistered(published.length ? published : list)[0];
}
