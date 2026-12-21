import { useCallback, useEffect, useState } from 'react';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import {
  createMySecret,
  getMyInputs,
  inputStatus,
  listMySecrets,
  parseInputText,
  putMyInputs,
  type EditableInput,
  type InputBinding,
  type MySecret,
} from '@/lib/my-inputs';

export type McpInputsPanelProps = {
  tenantId: string;
  principalId: string;
  adminBearer?: string;
  /** Display name of the MCP. */
  server: string;
  /** MCP version id (`source_meta.id`) — bindings are per version. */
  sourceId: string;
  /** Overlay tenant: the agent I use this MCP through — values go to P(me, agent). */
  agentId?: string;
  draft?: Record<string, InputBinding | null>;
  onDraft?: (name: string, value: InputBinding | null) => void;
  /** Called after any binding change (e.g. to re-run the pre-chat check). */
  onChanged?: () => void;
  /** Show only items that still block (pre-chat check). */
  onlyNeeded?: boolean;
};

const STATUS_TEXT = {
  mine: '내 값 사용',
  admin: '관리자 값 사용',
  needed: '입력 필요',
  empty: '비어 있음',
} as const;

/**
 * Per-MCP user inputs (bundle-inputs-user-secrets.md §6.3 · §6.4).
 * New drafts stay in the modal until the Agent version exists.
 */
export function McpInputsPanel(props: McpInputsPanelProps) {
  const { tenantId, principalId, adminBearer, server, sourceId, onChanged, onlyNeeded } = props;
  const [overlayMode, setOverlayMode] = useState(false);
  const [items, setItems] = useState<EditableInput[] | null>(null);
  const [secrets, setSecrets] = useState<MySecret[]>([]);
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(async () => {
    const opts = { tenantId, principalId, adminBearer };
    try {
      const its = await getMyInputs({ ...opts, sourceId, agentId: props.agentId, onMode:setOverlayMode });
      setItems(its);
      if (its.some((i) => i.secret)) setSecrets(await listMySecrets(opts));
    } catch (e) {
      setItems([]);
      setError(e instanceof Error ? e.message : String(e));
    }
  }, [tenantId, principalId, adminBearer, sourceId, props.agentId]);

  useEffect(() => {
    void load();
  }, [load]);

  async function save(name: string, binding: InputBinding | null) {
    setError(null);
    try {
      if (overlayMode && props.onDraft) {
        props.onDraft(name,binding);
        return;
      }
      const next = await putMyInputs({
        agentId: props.agentId,
        tenantId,
        principalId,
        adminBearer,
        sourceId,
        bindings: { [name]: binding },
      });
      setItems(next);
      onChanged?.();
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    }
  }

  async function createAndBind(name: string, label: string, value: string) {
    setError(null);
    try {
      const s = await createMySecret({ tenantId, principalId, adminBearer, name: label, value });
      setSecrets(await listMySecrets({ tenantId, principalId, adminBearer }));
      await save(name, { user_secret_id: s.id });
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    }
  }

  if (!items || items.length === 0) return null;
  const visible = overlayMode && props.draft ? items.map(i =>
    Object.hasOwn(props.draft!,i.name) ? {...i,binding:props.draft![i.name]} : i) : items;
  const shown = onlyNeeded || (overlayMode && props.agentId) ? items.filter((i) => inputStatus(i) === 'needed') : visible;
  if (shown.length === 0) return null;

  return (
    <div className="mt-2 grid gap-2 rounded-lg border border-[var(--aura-chat-border)] bg-white p-3" data-mcp-inputs={server}>
      <p className="text-[11px] text-[var(--aura-chat-muted)]">
        {overlayMode ? `${server} 설정은 이 에이전트에서만 사용해요.` : `${server}의 같은 버전을 쓰는 내 다른 에이전트에도 적용돼요.`}
      </p>
      {shown.map((item) => (
        <InputRow
          key={item.name}
          item={item}
          secrets={secrets}
          onSave={(b) => void save(item.name, b)}
          onCreateSecret={(label, value) => void createAndBind(item.name, label, value)}
        />
      ))}
      {error ? <p className="text-xs text-[var(--aura-chat-danger)]">{error}</p> : null}
    </div>
  );
}

function InputRow({
  item,
  secrets,
  onSave,
  onCreateSecret,
}: {
  item: EditableInput;
  secrets: MySecret[];
  onSave: (b: InputBinding | null) => void;
  onCreateSecret: (label: string, value: string) => void;
}) {
  const status = inputStatus(item);
  const label = item.label || item.name;
  const bound = item.binding && 'value' in item.binding ? item.binding.value : undefined;
  const [text, setText] = useState(bound === undefined ? '' : String(bound));
  const [newOpen, setNewOpen] = useState(false);
  const [newLabel, setNewLabel] = useState(label);
  const [newValue, setNewValue] = useState('');
  const [err, setErr] = useState<string | null>(null);
  const boundSecret = item.binding && 'user_secret_id' in item.binding ? item.binding.user_secret_id : '';

  return (
    <div className="grid gap-1">
      <div className="flex items-center justify-between gap-2">
        <span className="text-xs font-medium text-[var(--aura-chat-ink)]">
          {label}
          {item.required ? <span className="text-[var(--aura-chat-danger)]"> *</span> : null}
        </span>
        <span
          className={`rounded px-1.5 py-0.5 text-[10px] ${
            status === 'needed'
              ? 'bg-[#FEE2E2] text-[var(--aura-chat-danger)]'
              : status === 'mine'
                ? 'bg-[#EDE9FE] text-[#6D28D9]'
                : 'bg-[#F5F5F5] text-[var(--aura-chat-muted)]'
          }`}
        >
          {STATUS_TEXT[status]}
        </span>
      </div>
      {item.description ? <p className="text-[11px] text-[var(--aura-chat-muted)]">{item.description}</p> : null}
      {item.help_url ? (
        <a className="text-[11px] text-[var(--aura-chat-accent)] underline" href={item.help_url} target="_blank" rel="noreferrer">
          발급 방법
        </a>
      ) : null}
      {item.secret ? (
        <div className="grid gap-1">
          <select
            className="h-8 rounded-md border px-2 text-xs"
            value={boundSecret}
            onChange={(e) => {
              const v = e.target.value;
              if (v === '__new') {
                setNewOpen(true);
                return;
              }
              onSave(v ? { user_secret_id: v } : null);
            }}
          >
            <option value="">{item.admin_value_set ? '관리자 기본값 사용' : '— 선택 —'}</option>
            {secrets.map((s) => (
              <option key={s.id} value={s.id}>
                {s.name}
              </option>
            ))}
            <option value="__new">+ 새 시크릿 만들기</option>
          </select>
          {newOpen ? (
            <div className="flex gap-1">
              <Input className="h-8 text-xs" value={newLabel} placeholder="이름" onChange={(e) => setNewLabel(e.target.value)} />
              <Input
                className="h-8 text-xs"
                type="password"
                autoComplete="off"
                value={newValue}
                placeholder={item.placeholder || '값'}
                onChange={(e) => setNewValue(e.target.value)}
              />
              <Button
                type="button"
                size="sm"
                disabled={!newLabel.trim() || !newValue}
                onClick={() => {
                  const parsed = parseInputText(item, newValue);
                  if (!parsed.ok) {
                    setErr(parsed.error);
                    return;
                  }
                  setErr(null);
                  onCreateSecret(newLabel.trim(), newValue);
                  setNewValue('');
                  setNewOpen(false);
                }}
              >
                저장
              </Button>
            </div>
          ) : null}
        </div>
      ) : (
        <div className="flex gap-1">
          {item.type === 'select' ? (
            <select className="h-8 flex-1 rounded-md border px-2 text-xs" value={text} onChange={(e) => setText(e.target.value)}>
              <option value="">{item.admin_value_set ? `관리자 기본값 (${String(item.admin_value)})` : '— 선택 —'}</option>
              {(item.options ?? []).map((o) => (
                <option key={o} value={o}>
                  {o}
                </option>
              ))}
            </select>
          ) : item.type === 'boolean' ? (
            <select className="h-8 flex-1 rounded-md border px-2 text-xs" value={text} onChange={(e) => setText(e.target.value)}>
              <option value="">{item.admin_value_set ? `관리자 기본값 (${String(item.admin_value)})` : '— 선택 —'}</option>
              <option value="true">true</option>
              <option value="false">false</option>
            </select>
          ) : (
            <Input
              className="h-8 text-xs"
              value={text}
              placeholder={
                item.admin_value_set ? `관리자 기본값: ${String(item.admin_value)}` : item.placeholder || ''
              }
              onChange={(e) => setText(e.target.value)}
            />
          )}
          <Button
            type="button"
            size="sm"
            variant="outline"
            onClick={() => {
              if (text === '') {
                setErr(null);
                onSave(null);
                return;
              }
              const parsed = parseInputText(item, text);
              if (!parsed.ok) {
                setErr(parsed.error);
                return;
              }
              setErr(null);
              onSave({ value: parsed.value });
            }}
          >
            {text === '' ? '기본값' : '저장'}
          </Button>
        </div>
      )}
      {err ? <p className="text-[11px] text-[var(--aura-chat-danger)]">{err}</p> : null}
    </div>
  );
}
