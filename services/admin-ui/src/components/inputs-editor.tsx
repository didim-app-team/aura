import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { useAdminApi } from '@/hooks/use-admin-api';
import {
  INPUT_TYPES,
  adminValueGaps,
  newInputRow,
  parseSharedSecretRef,
  sharedSecretRef,
  type InputItem,
  type InputRow,
  type InputType,
} from '@/lib/bundle-inputs';
import { formatApiError } from '@/lib/errors';
import { isValidSecretName } from '@/lib/secrets-ref';
import { useSession } from '@/stores/session';
import { useToast } from '@/stores/toast';

type SharedSecret = { name: string; keys: string[] };

type Props = {
  id?: string;
  rows: InputRow[];
  onChange: (next: InputRow[]) => void;
};

/**
 * Bundle input items editor (kind=mcp) — bundle-inputs-user-secrets.md §6.1.
 * Plain admin value → config · secret admin value → shared Secret key (write-only).
 */
export function InputsEditor({ id = 'src-inputs', rows, onChange }: Props) {
  const api = useAdminApi();
  const tenantId = useSession((s) => s.tenantId);
  const shared = useQuery({
    queryKey: ['secrets-shared', tenantId],
    enabled: !!tenantId,
    retry: false,
    queryFn: async () => {
      const r = await api.get<{ items: SharedSecret[] }>('/v1/secrets', { scope: 'shared' });
      if (r.status === 501) return [] as SharedSecret[];
      if (r.status >= 400) throw new Error(formatApiError(r));
      return r.body.items || [];
    },
  });
  const gaps = adminValueGaps(rows);

  function patchItem(i: number, patch: Partial<InputItem>) {
    onChange(
      rows.map((r, j) => {
        if (j !== i) return r;
        const item = { ...r.item, ...patch } as InputItem;
        if (item.type !== 'select') delete item.options;
        if (item.secret && item.type !== 'string' && item.type !== 'multiline') item.type = 'string';
        return {
          item,
          adminText: item.secret ? '' : r.adminText,
          secretRef: item.secret ? r.secretRef : '',
        };
      })
    );
  }
  function patchRow(i: number, patch: Partial<InputRow>) {
    onChange(rows.map((r, j) => (j === i ? { ...r, ...patch } : r)));
  }

  return (
    <div className="space-y-2" id={id}>
      <div className="flex items-center justify-between">
        <Label>Input items</Label>
        <Button type="button" size="sm" variant="outline" id={`${id}-add`} onClick={() => onChange([...rows, newInputRow()])}>
          Add item
        </Button>
      </div>
      <p className="text-xs text-neutral-500">
        Values the MCP needs (API keys, endpoints…). <b>Allow user value</b> lets Chat users set their own
        value or personal secret; without it only the admin value is used. Secret values never go into
        Config — pick a shared Secret key.
      </p>
      {rows.length === 0 ? <p className="text-xs text-neutral-400">No input items.</p> : null}
      {rows.map((row, i) => (
        <InputRowEditor
          key={`${id}-${i}`}
          id={`${id}-${i}`}
          row={row}
          shared={shared.data || []}
          onItem={(p) => patchItem(i, p)}
          onRow={(p) => patchRow(i, p)}
          onRemove={() => onChange(rows.filter((_, j) => j !== i))}
        />
      ))}
      {gaps.length ? (
        <p id={`${id}-gaps`} className="rounded-md border border-amber-200 bg-amber-50 px-3 py-2 text-xs text-amber-900">
          Activate will be refused until these required items (not user-editable) have an admin value:{' '}
          <span className="font-mono">{gaps.join(', ')}</span>
        </p>
      ) : null}
    </div>
  );
}

function InputRowEditor({
  id,
  row,
  shared,
  onItem,
  onRow,
  onRemove,
}: {
  id: string;
  row: InputRow;
  shared: SharedSecret[];
  onItem: (p: Partial<InputItem>) => void;
  onRow: (p: Partial<InputRow>) => void;
  onRemove: () => void;
}) {
  const { item } = row;
  const sel = parseSharedSecretRef(row.secretRef);
  return (
    <div className="space-y-2 rounded-md border border-neutral-200 p-2">
      <div className="grid gap-2 md:grid-cols-[minmax(8rem,1fr)_minmax(8rem,1fr)_8rem_auto]">
        <Input
          id={`${id}-name`}
          value={item.name}
          placeholder="name (lower_snake)"
          className="font-mono text-xs"
          onChange={(e) => onItem({ name: e.target.value })}
        />
        <Input
          id={`${id}-label`}
          value={item.label || ''}
          placeholder="label"
          onChange={(e) => onItem({ label: e.target.value || undefined })}
        />
        <select
          id={`${id}-type`}
          className="h-9 rounded-md border px-2 text-sm"
          value={item.type}
          onChange={(e) => onItem({ type: e.target.value as InputType })}
        >
          {INPUT_TYPES.filter((t) => !item.secret || t === 'string' || t === 'multiline').map((t) => (
            <option key={t} value={t}>
              {t}
            </option>
          ))}
        </select>
        <Button type="button" size="sm" variant="outline" onClick={onRemove}>
          Remove
        </Button>
      </div>
      <Input
        id={`${id}-desc`}
        value={item.description || ''}
        placeholder="description (shown to users)"
        onChange={(e) => onItem({ description: e.target.value || undefined })}
      />
      <div className="flex flex-wrap gap-4 text-sm">
        <Check id={`${id}-secret`} label="Secret" checked={!!item.secret} onChange={(v) => onItem({ secret: v })} />
        <Check id={`${id}-required`} label="Required" checked={!!item.required} onChange={(v) => onItem({ required: v })} />
        <Check
          id={`${id}-editable`}
          label="Allow user value"
          checked={!!item.user_editable}
          onChange={(v) => onItem({ user_editable: v })}
        />
      </div>
      {item.type === 'select' ? (
        <Input
          id={`${id}-options`}
          value={(item.options || []).join(',')}
          placeholder="options (comma separated)"
          onChange={(e) =>
            onItem({ options: e.target.value.split(',').map((s) => s.trim()).filter(Boolean) })
          }
        />
      ) : null}
      {item.type === 'string' || item.type === 'multiline' ? (
        <Input
          id={`${id}-pattern`}
          value={item.validate?.pattern || ''}
          placeholder="validate pattern (regex, optional)"
          className="font-mono text-xs"
          onChange={(e) => onItem({ validate: e.target.value ? { ...item.validate, pattern: e.target.value } : undefined })}
        />
      ) : null}
      {item.secret ? (
        <SharedSecretPicker id={`${id}-ref`} shared={shared} value={row.secretRef} selected={sel} onChange={(ref) => onRow({ secretRef: ref })} />
      ) : (
        <Input
          id={`${id}-admin`}
          value={row.adminText}
          placeholder={item.user_editable ? 'admin value (default · user may override)' : 'admin value'}
          onChange={(e) => onRow({ adminText: e.target.value })}
        />
      )}
    </div>
  );
}

function SharedSecretPicker({
  id,
  shared,
  value,
  selected,
  onChange,
}: {
  id: string;
  shared: SharedSecret[];
  value: string;
  selected: { name: string; key: string } | null;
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

function Check({ id, label, checked, onChange }: { id: string; label: string; checked: boolean; onChange: (v: boolean) => void }) {
  return (
    <label className="flex cursor-pointer items-center gap-1" htmlFor={id}>
      <input id={id} type="checkbox" checked={checked} onChange={(e) => onChange(e.target.checked)} />
      {label}
    </label>
  );
}
