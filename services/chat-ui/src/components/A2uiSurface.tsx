import type { ReactNode } from 'react';
import type { A2uiComponent, RenderedSurface } from '@/lib/a2ui-renderer';
import { bindComponentProps } from '@/lib/a2ui-renderer';
import { cn } from '@/lib/utils';

export type A2uiSurfaceProps = {
  surface: RenderedSurface;
  onAction?: (surfaceId: string, payload: unknown) => void;
};

function renderNode(
  c: A2uiComponent,
  surfaceId: string,
  onAction?: (surfaceId: string, payload: unknown) => void,
): ReactNode {
  const name = c.component;
  if (name === 'Text') {
    return (
      <p key={c.id} className="text-sm text-neutral-800">
        {String(c.text ?? '')}
      </p>
    );
  }
  if (name === 'Button') {
    const label = String(c.label ?? c.text ?? 'OK');
    const action = c.action ?? { name: 'click', sourceComponentId: c.id };
    return (
      <button
        key={c.id}
        type="button"
        className="mt-1 rounded-md border border-neutral-300 bg-white px-3 py-1.5 text-sm text-neutral-900 hover:bg-neutral-50 disabled:cursor-not-allowed disabled:opacity-50 disabled:hover:bg-white"
        // No handler = view-only (reopened session whose run is over).
        disabled={!onAction}
        title={onAction ? undefined : '지난 대화의 화면은 보기 전용입니다'}
        onClick={() => onAction?.(surfaceId, action)}
      >
        {label}
      </button>
    );
  }
  if (name === 'TextField') {
    return (
      <input
        key={c.id}
        className="mt-1 w-full rounded-md border border-neutral-300 px-2 py-1 text-sm"
        defaultValue={String(c.value ?? '')}
        placeholder={String(c.placeholder ?? '')}
        readOnly
      />
    );
  }
  if (name === 'Image') {
    const src = String(c.url ?? c.src ?? '');
    if (!src) return null;
    return (
      <img
        key={c.id}
        src={src}
        alt={String(c.alt ?? '')}
        className="mt-1 max-h-48 rounded object-contain"
      />
    );
  }
  if (name === 'Citation') {
    const title = String(c.title ?? c.label ?? 'Source');
    const url = String(c.url ?? c.href ?? '');
    const excerpt = String(c.excerpt ?? c.text ?? '');
    return (
      <aside
        key={c.id}
        className="mt-1 rounded border border-[var(--aura-chat-border)] bg-white/90 px-2 py-1.5 text-left text-[11px] text-[var(--aura-chat-ink)]"
        data-citation
      >
        <div className="font-medium">{title}</div>
        {excerpt ? <p className="mt-0.5 opacity-80">{excerpt}</p> : null}
        {url ? (
          <span className="mt-0.5 block truncate text-[var(--aura-chat-accent)]">
            {url}
          </span>
        ) : null}
      </aside>
    );
  }
  if (name === 'Card' || name === 'Column' || name === 'Row') {
    const kids = Array.isArray(c.children) ? (c.children as A2uiComponent[]) : [];
    return (
      <div
        key={c.id}
        className={cn(
          name === 'Row' && 'flex flex-row flex-wrap gap-2',
          name === 'Column' && 'flex flex-col gap-1',
          name === 'Card' && 'rounded-md border border-neutral-200 bg-white/80 p-3',
        )}
      >
        {kids.map((child) => renderNode(child, surfaceId, onAction))}
      </div>
    );
  }
  return (
    <div key={c.id} className="text-xs text-neutral-500">
      [{name}]
    </div>
  );
}

export function A2uiSurfaceView({ surface, onAction }: A2uiSurfaceProps) {
  const bound = surface.components.map((c) =>
    bindComponentProps(c, surface.dataModel),
  );
  return (
    <div
      className="mt-2 space-y-1 rounded-md border border-indigo-100 bg-indigo-50/40 p-3"
      data-surface-id={surface.surfaceId}
    >
      {bound.map((c) => renderNode(c, surface.surfaceId, onAction))}
      {surface.rejected.length > 0 ? (
        <p className="text-[11px] text-amber-700">
          rejected: {surface.rejected.join(', ')}
        </p>
      ) : null}
    </div>
  );
}
