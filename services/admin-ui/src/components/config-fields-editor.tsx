import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Textarea } from '@/components/ui/textarea';
import { useAdminApi } from '@/hooks/use-admin-api';
import { INPUT_TYPES, parseSharedSecretRef, sharedSecretRef } from '@/lib/bundle-inputs';
import {
  blankField,
  isDescribed,
  requiredGaps,
  unsupportedFields,
  type ConfigField,
  type FieldCapabilities,
  type FieldType,
} from '@/lib/config-fields';
import { formatApiError } from '@/lib/errors';
import { isValidSecretName } from '@/lib/secrets-ref';
import { useSession } from '@/stores/session';
import { useToast } from '@/stores/toast';

type SharedSecret = { name: string; keys: string[] };

type Props = {
  id?: string;
  fields: ConfigField[];
  onChange: (next: ConfigField[]) => void;
  caps: FieldCapabilities;
};

const UNSUPPORTED_HINT = 'Needs an MCP bundle on nodejs/python — the runner picks this value at call time.';

function valueRows(value: string): number {
  const lines = (value || '').split('\n').length;
  return Math.min(16, Math.max(2, lines));
}

/**
 * Bundle Config table (bundle-inputs-user-secrets.md §6.1). Each row is a key/value; open
 * "Details" to add a label, description, type or checks — that turns it into an input item.
 */
export function ConfigFieldsEditor({ id = 'src-config', fields, onChange, caps }: Props) {
  const api = useAdminApi();
  const tenantId = useSession((s) => s.tenantId);
  const [open, setOpen] = useState<Set<number>>(() => new Set());
  const shared = useQuery({
    queryKey: ['secrets-shared', tenantId],
    enabled: !!tenantId && caps.secret,
    retry: false,
    queryFn: async () => {
      const r = await api.get<{ items: SharedSecret[] }>('/v1/secrets', { scope: 'shared' });
      if (r.status === 501) return [] as SharedSecret[];
      if (r.status >= 400) throw new Error(formatApiError(r));
      return r.body.items || [];
    },
  });
  const gaps = requiredGaps(fields);
  const unsupported = unsupportedFields(fields, caps);

  function patch(i: number, p: Partial<ConfigField>) {
    onChange(
      fields.map((f, j) => {
        if (j !== i) return f;
        const next = { ...f, ...p };
        if (next.type !== 'select') delete next.options;
        if (next.secret) {
          if (next.type !== 'string' && next.type !== 'multiline') next.type = 'string';
          next.value = '';
        } else {
          next.secretRef = '';
        }
        return next;
      })
    );
  }
  function toggle(i: number) {
    setOpen((s) => {
      const n = new Set(s);
      if (n.has(i)) n.delete(i);
      else n.add(i);
      return n;
    });
  }
  function remove(i: number) {
    setOpen(new Set());
    const rest = fields.filter((_, j) => j !== i);
    onChange(rest.length ? rest : [blankField()]);
  }

  return (
    <div className="space-y-2" id={id}>
      <Label htmlFor={`${id}-0-key`}>Config</Label>
      <p className="text-xs text-neutral-500">
        Key/value the bundle receives as cfg. Open <b>Details</b> to describe a field (label, description,
        type, Required) — Chat and activate use it.
        {caps.secret
          ? ' Secret values go to a shared Secret key, never here. Allow user value lets Chat users set their own value.'
          : ''}
      </p>
      <div className="space-y-2">
        {fields.map((f, i) => (
          <FieldRow
            key={`${id}-${i}`}
            id={`${id}-${i}`}
            field={f}
            open={open.has(i)}
            caps={caps}
            shared={shared.data || []}
            onToggle={() => toggle(i)}
            onPatch={(p) => patch(i, p)}
            onRemove={() => remove(i)}
          />
        ))}
      </div>
      <Button id={`${id}-add`} type="button" variant="outline" size="sm" onClick={() => onChange([...fields, blankField()])}>
        Add field
      </Button>
      <p className="text-xs text-neutral-500">
        Plain values: numbers/bools/JSON parse automatically; objects/arrays show as pretty JSON. Empty keys are ignored.
        No runtime key.
      </p>
      {unsupported.length ? (
        <p id={`${id}-unsupported`} className="rounded-md border border-red-200 bg-red-50 px-3 py-2 text-xs text-red-900">
          Secret / Allow user value only work for MCP bundles on nodejs/python. Clear them on:{' '}
          <span className="font-mono">{unsupported.join(', ')}</span>
        </p>
      ) : null}
      {gaps.length ? (
        <p id={`${id}-gaps`} className="rounded-md border border-amber-200 bg-amber-50 px-3 py-2 text-xs text-amber-900">
          Activate will be refused until these required fields have a value:{' '}
          <span className="font-mono">{gaps.join(', ')}</span>
        </p>
      ) : null}
    </div>
  );
}

function badges(f: ConfigField): string[] {
  const out: string[] = [];
  if (f.type !== 'auto') out.push(f.type);
  if (f.required) out.push('required');
  if (f.secret) out.push('secret');
  if (f.user_editable) out.push('user value');
  if (!out.length && isDescribed(f)) out.push('described');
  return out;
}

function FieldRow({
  id,
  field: f,
  open,
  caps,
  shared,
  onToggle,
  onPatch,
  onRemove,
}: {
  id: string;
  field: ConfigField;
  open: boolean;
  caps: FieldCapabilities;
  shared: SharedSecret[];
  onToggle: () => void;
  onPatch: (p: Partial<ConfigField>) => void;
  onRemove: () => void;
}) {
  const tags = badges(f);
  return (
    <div className="space-y-2 rounded-md border border-neutral-200 p-2">
      <div className="grid gap-2 md:grid-cols-[minmax(8rem,1fr)_minmax(12rem,2fr)_auto]">
        <div className="space-y-1 md:self-start">
          <Input
            id={`${id}-key`}
            value={f.key}
            onChange={(e) => onPatch({ key: e.target.value })}
            placeholder="key"
            className="font-mono text-xs"
          />
          {f.label ? <p className="truncate text-xs text-neutral-600">{f.label}</p> : null}
          {tags.length ? (
            <div className="flex flex-wrap gap-1">
              {tags.map((t) => (
                <span key={t} className="rounded bg-neutral-100 px-1.5 py-0.5 text-[10px] text-neutral-700">
                  {t}
                </span>
              ))}
            </div>
          ) : null}
        </div>
        {f.secret ? (
          <SharedSecretPicker
            id={`${id}-ref`}
            shared={shared}
            value={f.secretRef}
            onChange={(ref) => onPatch({ secretRef: ref })}
          />
        ) : f.type === 'select' ? (
          <select
            id={`${id}-value`}
            className="h-9 rounded-md border px-2 text-sm md:self-start"
            value={f.value}
            onChange={(e) => onPatch({ value: e.target.value })}
          >
            <option value="">— no value —</option>
            {(f.options || []).map((o) => (
              <option key={o} value={o}>
                {o}
              </option>
            ))}
          </select>
        ) : (
          <Textarea
            id={`${id}-value`}
            value={f.value}
            onChange={(e) => onPatch({ value: e.target.value })}
            placeholder={
              f.user_editable ? 'value (default · users may set their own)' : isDescribed(f) ? 'value' : 'value (JSON ok)'
            }
            rows={valueRows(f.value)}
            spellCheck={false}
            className="min-h-[2.5rem] resize-y font-mono text-xs leading-relaxed"
          />
        )}
        <div className="flex gap-1 md:flex-col md:self-start">
          <Button type="button" variant="outline" size="sm" id={`${id}-details`} onClick={onToggle}>
            {open ? 'Hide' : 'Details'}
          </Button>
          <Button type="button" variant="outline" size="sm" onClick={onRemove}>
            Remove
          </Button>
        </div>
      </div>
      {open ? (
        <div className="space-y-2 rounded-md bg-neutral-50 p-2">
          <div className="grid gap-2 md:grid-cols-[minmax(8rem,1fr)_10rem]">
            <Input
              id={`${id}-label`}
              value={f.label || ''}
              placeholder="label (shown to users)"
              onChange={(e) => onPatch({ label: e.target.value || undefined })}
            />
            <select
              id={`${id}-type`}
              className="h-9 rounded-md border px-2 text-sm"
              value={f.type}
              onChange={(e) => onPatch({ type: e.target.value as FieldType })}
            >
              {!f.secret ? <option value="auto">type: auto</option> : null}
              {INPUT_TYPES.filter((t) => !f.secret || t === 'string' || t === 'multiline').map((t) => (
                <option key={t} value={t}>
                  {t}
                </option>
              ))}
            </select>
          </div>
          <Input
            id={`${id}-desc`}
            value={f.description || ''}
            placeholder="description (what it is, where to get it)"
            onChange={(e) => onPatch({ description: e.target.value || undefined })}
          />
          <div className="flex flex-wrap gap-4 text-sm">
            <Check id={`${id}-required`} label="Required" checked={!!f.required} onChange={(v) => onPatch({ required: v })} />
            <Check
              id={`${id}-secret`}
              label="Secret"
              checked={!!f.secret}
              disabled={!caps.secret && !f.secret}
              title={caps.secret ? undefined : UNSUPPORTED_HINT}
              onChange={(v) => onPatch({ secret: v })}
            />
            <Check
              id={`${id}-editable`}
              label="Allow user value"
              checked={!!f.user_editable}
              disabled={!caps.user_editable && !f.user_editable}
              title={caps.user_editable ? undefined : UNSUPPORTED_HINT}
              onChange={(v) => onPatch({ user_editable: v })}
            />
          </div>
          {!caps.secret ? <p className="text-xs text-neutral-500">Secret / Allow user value: {UNSUPPORTED_HINT}</p> : null}
          {f.type === 'select' ? (
            <Input
              id={`${id}-options`}
              value={(f.options || []).join(',')}
              placeholder="options (comma separated)"
              onChange={(e) => onPatch({ options: e.target.value.split(',').map((s) => s.trim()).filter(Boolean) })}
            />
          ) : null}
          {f.type === 'string' || f.type === 'multiline' ? (
            <Input
              id={`${id}-pattern`}
              value={f.pattern || ''}
              placeholder="validate pattern (regex, optional)"
              className="font-mono text-xs"
              onChange={(e) => onPatch({ pattern: e.target.value || undefined })}
            />
          ) : null}
        </div>
      ) : null}
    </div>
  );
}

function SharedSecretPicker({
  id,
  shared,
  value,
  onChange,
}: {
  id: string;
  shared: SharedSecret[];
  value: string;
  onChange: (ref: string) => void;
}) {
  const api = useAdminApi();
  const tenantId = useSession((s) => s.tenantId);
  const qc = useQueryClient();
  const pushToast = useToast((s) => s.push);
  const [creating, setCreating] = useState(false);
  const [name, setName] = useState('');
  const [key, setKey] = useState('value');
  const [secretValue, setSecretValue] = useState('');
  const selected = parseSharedSecretRef(value);

  const create = useMutation({
    mutationFn: async () => {
      if (!isValidSecretName(name.trim())) throw new Error('Invalid Secret name');
      if (!key.trim() || !secretValue) throw new Error('key and value required');
      const r = await api.put(`/v1/secrets/${encodeURIComponent(name.trim())}`, {
        scope: 'shared',
        data: { [key.trim()]: secretValue },
      });
      if (r.status >= 400) throw new Error(formatApiError(r));
      return sharedSecretRef(name.trim(), key.trim());
    },
    onSuccess: (ref) => {
      setSecretValue('');
      setCreating(false);
      onChange(ref);
      pushToast('Shared secret saved (value not shown again)', 'success');
      qc.invalidateQueries({ queryKey: ['secrets-shared', tenantId] });
    },
    onError: (e) => pushToast(formatApiError(e), 'error'),
  });

  const options = shared.flatMap((s) => s.keys.map((k) => ({ ref: sharedSecretRef(s.name, k), label: `${s.name} · ${k}` })));
  return (
    <div className="space-y-2">
      <div className="flex flex-wrap gap-2">
        <select
          id={id}
          className="h-9 min-w-[16rem] rounded-md border px-2 text-sm"
          value={value}
          onChange={(e) => onChange(e.target.value)}
        >
          <option value="">— no admin secret —</option>
          {value && !options.some((o) => o.ref === value) ? (
            <option value={value}>{selected ? `${selected.name} · ${selected.key}` : value}</option>
          ) : null}
          {options.map((o) => (
            <option key={o.ref} value={o.ref}>
              {o.label}
            </option>
          ))}
        </select>
        <Button type="button" size="sm" variant="outline" onClick={() => setCreating((v) => !v)}>
          {creating ? 'Cancel' : 'New shared secret'}
        </Button>
      </div>
      {creating ? (
        <div className="grid gap-2 md:grid-cols-[1fr_8rem_1fr_auto]">
          <Input id={`${id}-new-name`} value={name} placeholder="secret name" onChange={(e) => setName(e.target.value)} />
          <Input id={`${id}-new-key`} value={key} placeholder="key" onChange={(e) => setKey(e.target.value)} />
          <Input
            id={`${id}-new-value`}
            type="password"
            autoComplete="off"
            value={secretValue}
            placeholder="value (write-only)"
            onChange={(e) => setSecretValue(e.target.value)}
          />
          <Button type="button" size="sm" disabled={create.isPending} onClick={() => create.mutate()}>
            Save
          </Button>
        </div>
      ) : null}
    </div>
  );
}

function Check({
  id,
  label,
  checked,
  disabled,
  title,
  onChange,
}: {
  id: string;
  label: string;
  checked: boolean;
  disabled?: boolean;
  title?: string;
  onChange: (v: boolean) => void;
}) {
  return (
    <label
      className={`flex items-center gap-1 ${disabled ? 'cursor-not-allowed text-neutral-400' : 'cursor-pointer'}`}
      htmlFor={id}
      title={title}
    >
      <input id={id} type="checkbox" checked={checked} disabled={disabled} onChange={(e) => onChange(e.target.checked)} />
      {label}
    </label>
  );
}
