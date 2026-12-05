import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useMemo, useState } from 'react';
import { Drawer } from '@/components/drawer';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { useAdminApi } from '@/hooks/use-admin-api';
import { formatApiError } from '@/lib/errors';
import {
  isValidSecretName,
  parseSecretsRefName,
  SECRETS_REF_FORMAT_HINT,
  SECRETS_REF_PLACEHOLDER,
  toSecretsRef,
  type SecretListItem,
} from '@/lib/secrets-ref';
import { useSession } from '@/stores/session';
import { useToast } from '@/stores/toast';

type Entry = { key: string; value: string };

type Props = {
  id?: string;
  value: string;
  onChange: (next: string) => void;
};

export function SecretsRefField({ id = 'ov-secrets-ref', value, onChange }: Props) {
  const api = useAdminApi();
  const tenantId = useSession((s) => s.tenantId);
  const qc = useQueryClient();
  const pushToast = useToast((s) => s.push);
  const [openList, setOpenList] = useState(false);
  const [writeOpen, setWriteOpen] = useState(false);
  const [writeName, setWriteName] = useState('');
  const [writeEntries, setWriteEntries] = useState<Entry[]>([
    { key: '', value: '' },
  ]);
  const [rotateKeys, setRotateKeys] = useState<string[]>([]);

  const list = useQuery({
    queryKey: ['secrets', tenantId],
    enabled: !!tenantId,
    queryFn: async () => {
      const r = await api.get<{ items: SecretListItem[] }>('/v1/secrets');
      if (r.status === 501) return [] as SecretListItem[];
      if (r.status >= 400) throw new Error(formatApiError(r));
      return r.body.items || [];
    },
    retry: false,
  });

  const items = list.data || [];
  const filter = value.trim().toLowerCase();
  const filtered = useMemo(() => {
    if (!filter) return items;
    return items.filter(
      (i) =>
        i.name.toLowerCase().includes(filter) ||
        i.secrets_ref.toLowerCase().includes(filter)
    );
  }, [items, filter]);

  const selectedName = parseSecretsRefName(value);
  const selectedMeta = items.find((i) => i.name === selectedName);

  const upsert = useMutation({
    mutationFn: async () => {
      const name = writeName.trim();
      if (!isValidSecretName(name)) throw new Error('Invalid Secret name');
      const data: Record<string, string> = {};
      for (const row of writeEntries) {
        const k = row.key.trim();
        if (!k) continue;
        data[k] = row.value;
      }
      if (Object.keys(data).length === 0 && rotateKeys.length === 0) {
        throw new Error('Add at least one key');
      }
      // Ensure rotate keys with blank value are sent for merge-keep.
      for (const k of rotateKeys) {
        if (!(k in data)) data[k] = '';
      }
      const r = await api.put<{ secret: SecretListItem }>(
        `/v1/secrets/${encodeURIComponent(name)}`,
        { data, merge: true, reason: 'admin-ui write-only' }
      );
      if (r.status >= 400) throw new Error(formatApiError(r));
      return r.body.secret;
    },
    onSuccess: (secret) => {
      onChange(secret.secrets_ref);
      setWriteOpen(false);
      void qc.invalidateQueries({ queryKey: ['secrets', tenantId] });
      pushToast(
        `Secret ${secret.name} saved (values not re-shown).`,
        'success'
      );
    },
    onError: (err: Error) => {
      pushToast(err.message || 'Secret save failed', 'error');
    },
  });

  function openCreate() {
    const fromRef = parseSecretsRefName(value);
    setWriteName(fromRef || '');
    setRotateKeys([]);
    setWriteEntries([{ key: '', value: '' }]);
    setWriteOpen(true);
  }

  function openRotate() {
    const name = selectedName || '';
    setWriteName(name);
    setRotateKeys(selectedMeta?.keys || []);
    setWriteEntries(
      (selectedMeta?.keys || []).map((key) => ({ key, value: '' }))
    );
    if (!selectedMeta?.keys?.length) {
      setWriteEntries([{ key: '', value: '' }]);
    }
    setWriteOpen(true);
  }

  return (
    <div className="space-y-1">
      <Label htmlFor={id}>Secrets ref</Label>
      <div className="relative">
        <Input
          id={id}
          value={value}
          onChange={(e) => {
            onChange(e.target.value);
            setOpenList(true);
          }}
          onFocus={() => setOpenList(true)}
          onBlur={() => {
            // allow click on option
            window.setTimeout(() => setOpenList(false), 150);
          }}
          placeholder={SECRETS_REF_PLACEHOLDER}
          spellCheck={false}
          autoComplete="off"
          className="font-mono text-xs"
        />
        {openList && filtered.length > 0 ? (
          <ul
            className="absolute z-20 mt-1 max-h-48 w-full overflow-auto rounded-md border border-neutral-200 bg-white py-1 text-sm shadow-sm"
            role="listbox"
          >
            {filtered.map((item) => (
              <li key={item.name}>
                <button
                  type="button"
                  className="flex w-full flex-col items-start gap-0.5 px-3 py-1.5 text-left hover:bg-neutral-50"
                  onMouseDown={(e) => e.preventDefault()}
                  onClick={() => {
                    onChange(item.secrets_ref);
                    setOpenList(false);
                  }}
                >
                  <span className="font-mono text-xs">{item.secrets_ref}</span>
                  <span className="text-[11px] text-neutral-500">
                    keys: {item.keys.length ? item.keys.join(', ') : '—'}
                  </span>
                </button>
              </li>
            ))}
          </ul>
        ) : null}
      </div>
      <div className="flex flex-wrap gap-1.5">
        <Button
          id={`${id}-create`}
          type="button"
          size="sm"
          variant="outline"
          className="h-7 text-xs"
          onClick={openCreate}
        >
          Create secret…
        </Button>
        {selectedName ? (
          <Button
            id={`${id}-rotate`}
            type="button"
            size="sm"
            variant="outline"
            className="h-7 text-xs"
            onClick={openRotate}
          >
            Rotate keys…
          </Button>
        ) : null}
        {value ? (
          <Button
            id={`${id}-clear`}
            type="button"
            size="sm"
            variant="outline"
            className="h-7 text-xs"
            onClick={() => onChange('')}
          >
            Clear
          </Button>
        ) : null}
      </div>
      {selectedMeta ? (
        <p className="text-xs text-neutral-500">
          Selected keys: {selectedMeta.keys.join(', ') || '—'}
        </p>
      ) : null}
      {list.isError ? (
        <p className="text-xs text-amber-700">
          Secret list unavailable — type a ref manually.
        </p>
      ) : null}
      <p className="text-xs text-neutral-500">{SECRETS_REF_FORMAT_HINT}</p>

      <Drawer
        open={writeOpen}
        title={rotateKeys.length ? 'Rotate secret keys' : 'Create secret'}
        size="lg"
        elevated
        onClose={() => !upsert.isPending && setWriteOpen(false)}
        footer={
          <div className="flex justify-end gap-2">
            <Button
              type="button"
              variant="outline"
              disabled={upsert.isPending}
              onClick={() => setWriteOpen(false)}
            >
              Cancel
            </Button>
            <Button
              type="button"
              disabled={upsert.isPending}
              onClick={() => upsert.mutate()}
            >
              {upsert.isPending ? 'Saving…' : 'Save secret'}
            </Button>
          </div>
        }
      >
        <div className="space-y-3 p-4">
          <div className="space-y-1">
            <Label htmlFor={`${id}-write-name`}>Secret name</Label>
            <Input
              id={`${id}-write-name`}
              value={writeName}
              disabled={!!rotateKeys.length}
              onChange={(e) => setWriteName(e.target.value)}
              placeholder="aura-naver-search"
              spellCheck={false}
              className="font-mono text-xs"
            />
            <p className="text-xs text-neutral-500">
              Saved as {writeName ? toSecretsRef(writeName) : 'k8s:secret/…'}.
              Values are never shown again after save.
            </p>
          </div>
          <div className="space-y-2">
            <Label>Keys (write-only)</Label>
            {writeEntries.map((row, index) => (
              <div
                key={`${id}-w-${index}`}
                className="grid gap-2 md:grid-cols-[1fr_1.5fr_auto]"
              >
                <Input
                  value={row.key}
                  onChange={(e) => {
                    const next = [...writeEntries];
                    next[index] = { ...row, key: e.target.value };
                    setWriteEntries(next);
                  }}
                  placeholder="key"
                  spellCheck={false}
                  className="font-mono text-xs"
                />
                <Input
                  type="password"
                  value={row.value}
                  onChange={(e) => {
                    const next = [...writeEntries];
                    next[index] = { ...row, value: e.target.value };
                    setWriteEntries(next);
                  }}
                  placeholder={
                    rotateKeys.includes(row.key)
                      ? 'leave blank to keep'
                      : 'value'
                  }
                  autoComplete="new-password"
                  className="font-mono text-xs"
                />
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  onClick={() => {
                    if (writeEntries.length <= 1) {
                      setWriteEntries([{ key: '', value: '' }]);
                      return;
                    }
                    setWriteEntries(writeEntries.filter((_, i) => i !== index));
                  }}
                >
                  Remove
                </Button>
              </div>
            ))}
            <Button
              type="button"
              size="sm"
              variant="outline"
              onClick={() =>
                setWriteEntries([...writeEntries, { key: '', value: '' }])
              }
            >
              Add key
            </Button>
          </div>
        </div>
      </Drawer>
    </div>
  );
}
