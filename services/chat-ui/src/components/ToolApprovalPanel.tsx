import { useEffect, useState } from 'react';
import { loadMcpToolModes, type McpToolModes, type ToolMode } from '@/lib/tool-approval';
import { cn } from '@/lib/utils';

const MODE_BADGE: Record<Exclude<ToolMode, 'auto'>, { label: string; className: string }> = {
  required: { label: '승인 필요', className: 'bg-[#FEF9C3] text-[var(--aura-chat-ink)]' },
  deny: { label: '차단됨', className: 'bg-[#FEE2E2] text-[var(--aura-chat-danger)]' },
};

function Row({
  label,
  hint,
  mode,
  checked,
  disabled,
  onToggle,
}: {
  label: string;
  hint?: string;
  mode: ToolMode;
  checked: boolean;
  disabled: boolean;
  onToggle: () => void;
}) {
  const badge = mode === 'auto' ? null : MODE_BADGE[mode];
  return (
    <li className="flex items-center gap-2 py-1">
      <span className="min-w-0 flex-1 truncate" title={hint || label}>
        {label}
      </span>
      {badge ? (
        <span className={cn('shrink-0 rounded px-1.5 py-0.5 text-[10px] font-medium', badge.className)}>{badge.label}</span>
      ) : null}
      {mode === 'deny' ? null : (
        <label className="flex shrink-0 items-center gap-1 text-[11px] text-[var(--aura-chat-muted)]">
          <input
            type="checkbox"
            className="size-3.5 accent-[var(--aura-chat-accent)]"
            aria-label={`${label} 실행 전 승인`}
            checked={mode === 'required' || checked}
            // The admin's policy already asks: an agent can add an approval, never remove one.
            disabled={disabled || mode === 'required'}
            onChange={onToggle}
          />
          실행 전 승인
        </label>
      )}
    </li>
  );
}

/** Per-tool «실행 전 승인» of one selected MCP (hitl-approval.md §3.5 · §3.6). */
export function ToolApprovalPanel({
  tenantId,
  principalId,
  adminBearer,
  server,
  version,
  value,
  disabled,
  onChange,
}: {
  tenantId: string;
  principalId: string;
  adminBearer?: string;
  server: string;
  version: string;
  /** Tool names, or ['*'] = every tool. */
  value: string[];
  disabled: boolean;
  onChange: (next: string[]) => void;
}) {
  const [modes, setModes] = useState<McpToolModes | null>(null);
  useEffect(() => {
    let live = true;
    setModes(null);
    void loadMcpToolModes({ tenantId, principalId, adminBearer }, server, version).then((m) => {
      if (live) setModes(m);
    });
    return () => {
      live = false;
    };
  }, [tenantId, principalId, adminBearer, server, version]);

  if (!modes) return <p className="mt-1 px-3 text-[11px] text-[var(--aura-chat-tertiary)]">도구 목록을 불러오는 중…</p>;
  const all = value.includes('*');
  const toggle = (name: string) => onChange(value.includes(name) ? value.filter((n) => n !== name) : [...value, name]);
  return (
    <div className="mt-1 rounded-lg border border-[var(--aura-chat-border)] bg-white px-3 py-2 text-xs text-[var(--aura-chat-ink)]">
      <ul>
        <Row
          label="모든 도구"
          mode={modes.tools ? 'auto' : (modes.fallback ?? 'auto')}
          checked={all}
          disabled={disabled}
          onToggle={() => onChange(all ? [] : ['*'])}
        />
        {(modes.tools ?? []).map((t) => (
          <Row
            key={t.name}
            label={t.name}
            hint={t.description}
            mode={t.mode}
            checked={all || value.includes(t.name)}
            disabled={disabled || all}
            onToggle={() => toggle(t.name)}
          />
        ))}
      </ul>
      {modes.tools ? null : (
        <p className="text-[11px] text-[var(--aura-chat-muted)]">
          도구 목록을 가져오지 못해 도구별로 고를 수 없습니다. 필수 입력값을 저장한 뒤 다시 열어 보세요.
        </p>
      )}
    </div>
  );
}
