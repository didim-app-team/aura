import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useEffect, useState } from 'react';
import { useSearchParams } from 'react-router-dom';
import { ConfirmDialog } from '@/components/confirm-dialog';
import { ConfigEntriesEditor } from '@/components/config-entries-editor';
import { Drawer } from '@/components/drawer';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { useAdminApi } from '@/hooks/use-admin-api';
import {
  configFromEntries,
  entriesFromConfig,
  overlayEntriesFromSourceConfig,
  type ConfigEntry,
} from '@/lib/config-entries';
import { formatSourceLabel } from '@/lib/display';
import { formatApiError } from '@/lib/errors';
import { overlaySchema, reasonSchema, uuidSchema } from '@/lib/schemas';
import { SecretsRefField } from '@/components/secrets-ref-field';
import type { SourceDetail } from '@/lib/source-prefill';
import { useSession } from '@/stores/session';
import { useToast } from '@/stores/toast';

type SourceRow = {
  id: string;
  kind: string;
  name: string;
  version: string;
  status: string;
};

type OverlayRow = {
  id: string;
  principal_id: string;
  secrets_ref: string | null;
  /** Delegated principal P(S, A): S, and the agent version A it acts through (overlay.md §2). */
  on_behalf_of?: string | null;
  via_source_meta_id?: string | null;
  revision?: string;
  bindings?: Record<string, { user_secret_id?: string; value?: unknown }>;
  updated_at?: string;
  config?: Record<string, unknown>;
};

type DrawerMode = 'create' | 'edit' | null;

export function OverlaysPage() {
  const api = useAdminApi();
  const tenantId = useSession((s) => s.tenantId);
  const qc = useQueryClient();
  const pushToast = useToast((s) => s.push);
  const [searchParams, setSearchParams] = useSearchParams();
  const [sourceId, setSourceId] = useState('');
  /** Overlay tenant: agent version S acts through — the overlay then belongs to P(S, agent). */
  const [viaAgentId, setViaAgentId] = useState('');
  const [current, setCurrent] = useState<OverlayRow>();
  const [drawer, setDrawer] = useState<DrawerMode>(null);
  const [principalId, setPrincipalId] = useState('');
  const [secretsRef, setSecretsRef] = useState('');
  const [entries, setEntries] = useState<ConfigEntry[]>(() => entriesFromConfig({}));
  const [deleteOpen, setDeleteOpen] = useState(false);
  const [deletePrincipal, setDeletePrincipal] = useState('');

  useEffect(() => {
    const fromQuery = searchParams.get('source') || '';
    if (fromQuery) setSourceId(fromQuery);
  }, [searchParams]);

  function selectSource(next: string) {
    setSourceId(next);
    const nextParams = new URLSearchParams(searchParams);
    if (next) nextParams.set('source', next);
    else nextParams.delete('source');
    setSearchParams(nextParams, { replace: true });
  }

  const sources = useQuery({
    queryKey: ['sources', tenantId],
    enabled: !!tenantId,
    queryFn: async () => {
      const r = await api.get<{ sources: SourceRow[] }>('/v1/sources');
      if (r.status >= 400) throw new Error(formatApiError(r));
      return r.body.sources || [];
    },
  });

  const sourceDetail = useQuery({
    queryKey: ['source', tenantId, sourceId],
    enabled: !!tenantId && !!sourceId,
    queryFn: async () => {
      const r = await api.get<{ source: SourceDetail }>(`/v1/sources/${encodeURIComponent(sourceId)}`);
      if (r.status >= 400) throw new Error(formatApiError(r));
      return r.body.source;
    },
  });

  const list = useQuery({
    queryKey: ['overlays', tenantId, sourceId],
    enabled: !!tenantId && !!sourceId,
    queryFn: async () => {
      const r = await api.get<{ overlays: OverlayRow[]; overlay_mode?: boolean }>(
        `/v1/sources/${sourceId}/overlays`,
      );
      if (r.status >= 400) throw new Error(formatApiError(r));
      return r.body;
    },
  });

  const scoped = list.data?.overlay_mode;
  const agentName = (id?: string | null) => sources.data?.find((s) => s.id === id)?.name || id || '—';
  const fields = sourceDetail.data?.inputs || [];
  async function openCreate() {
    setCurrent(undefined);
    setViaAgentId('');
    if (scoped) {
      setPrincipalId('');
      setEntries(
        overlayEntriesFromSourceConfig(
          Object.fromEntries([
            ...Object.keys(sourceDetail.data?.config || {})
              .filter((k) => !['owner_principal_id', 'visibility', 'runtime', 'tools'].includes(k))
              .map((k) => [k, '']),
            ...fields.map((i) => [i.name, '']),
          ]),
        ),
      );
      setDrawer('create');
      return;
    }
    setPrincipalId('');
    setSecretsRef('');
    setDrawer('create');
    try {
      let config = sourceDetail.data?.config;
      if ((!config || Object.keys(config).length === 0) && sourceId) {
        const r = await api.get<{ source: SourceDetail }>(`/v1/sources/${encodeURIComponent(sourceId)}`);
        if (r.status < 400) config = r.body.source?.config || {};
      }
      setEntries(overlayEntriesFromSourceConfig(config || {}));
    } catch {
      setEntries(entriesFromConfig({}));
    }
  }

  function openEdit(row: OverlayRow) {
    setPrincipalId(row.on_behalf_of || row.principal_id);
    setSecretsRef(row.secrets_ref || '');
    setCurrent(row);
    setViaAgentId(row.via_source_meta_id || '');
    setEntries(
      entriesFromConfig(
        scoped
          ? Object.fromEntries(
              Object.entries(row.bindings || {}).map(([key, b]) => [key, b.user_secret_id ?? b.value]),
            )
          : row.config || {},
      ),
    );
    setDrawer('edit');
  }

  function closeDrawer() {
    if (upsert.isPending) return;
    setDrawer(null);
  }

  const upsert = useMutation({
    mutationFn: async () => {
      uuidSchema.parse(sourceId);
      const config = configFromEntries(entries, { omitBlankValues: true });
      if (scoped) {
        for (const field of fields) {
          if (field.type === 'number' || field.type === 'boolean' || !Object.hasOwn(config, field.name))
            continue;
          config[field.name] = entries.find((e) => e.key.trim() === field.name)?.value;
        }
      }
      const bindings = Object.fromEntries(
        [...new Set([...Object.keys(current?.bindings || {}), ...Object.keys(config)])].map((key) => [
          key,
          !Object.hasOwn(config, key)
            ? null
            : fields.find((i) => i.name === key)?.secret
              ? { user_secret_id: uuidSchema.parse(config[key]) }
              : { value: config[key] },
        ]),
      );
      for (const [name, binding] of Object.entries(bindings)) {
        if (JSON.stringify(current?.bindings?.[name]) === JSON.stringify(binding)) delete bindings[name];
      }
      const body = scoped
        ? { bindings, revision: current?.revision || '0' }
        : overlaySchema.parse({
            principal_id: principalId,
            config,
            secrets_ref: secretsRef || null,
          });
      // An overlay is addressed by principal only; through an agent that is P(S, agent),
      // which Control issues (or returns, if issued already).
      let target = current?.principal_id || principalId;
      if (scoped && !current && viaAgentId) {
        const d = await api.post<{ principal_id: string }>('/v1/principals/delegations', {
          on_behalf_of: principalId,
          agent_source_id: viaAgentId,
        });
        if (d.status >= 400) throw new Error(formatApiError(d));
        target = d.body.principal_id;
      }
      const r = await api.put(`/v1/sources/${sourceId}/overlays/${encodeURIComponent(target)}`, body);
      if (r.status >= 400) throw new Error(formatApiError(r));
      return r.body;
    },
    onSuccess: () => {
      pushToast('Overlay saved', 'success');
      setDrawer(null);
      qc.invalidateQueries({ queryKey: ['overlays', tenantId, sourceId] });
    },
    onError: (e) => pushToast(formatApiError(e), 'error'),
  });

  const remove = useMutation({
    mutationFn: async (reason: string) => {
      uuidSchema.parse(sourceId);
      const parsed = reasonSchema.parse({ reason });
      const r = await api.delete(
        `/v1/sources/${sourceId}/overlays/${encodeURIComponent(deletePrincipal)}`,
        scoped ? { ...parsed, revision: current?.revision } : parsed,
      );
      if (r.status >= 400) throw new Error(formatApiError(r));
      return r.body;
    },
    onSuccess: () => {
      pushToast('Overlay deleted', 'success');
      setDeleteOpen(false);
      setDeletePrincipal('');
      qc.invalidateQueries({ queryKey: ['overlays', tenantId, sourceId] });
    },
    onError: (e) => pushToast(formatApiError(e), 'error'),
  });

  if (!tenantId) {
    return <p className="text-sm text-neutral-600">Select a tenant first.</p>;
  }

  const selectedSource = (sources.data || []).find((s) => s.id === sourceId);

  return (
    <Card>
      <CardHeader className="flex flex-row items-center justify-between gap-2 space-y-0">
        <CardTitle>Overlays</CardTitle>
        <Button
          type="button"
          size="sm"
          disabled={!sourceId || !list.data || !sourceDetail.data}
          onClick={openCreate}
        >
          New overlay
        </Button>
      </CardHeader>
      <CardContent className="space-y-3">
        <div className="space-y-1">
          <Label htmlFor="ov-source">Source</Label>
          <select
            id="ov-source"
            className="h-9 w-full max-w-xl rounded-md border border-neutral-300 bg-white px-2 text-sm"
            value={sourceId}
            onChange={(e) => selectSource(e.target.value)}
          >
            <option value="">(select source)</option>
            {(sources.data || []).map((s) => (
              <option key={s.id} value={s.id}>
                {formatSourceLabel(s)}
              </option>
            ))}
          </select>
        </div>
        <div className="overflow-auto">
          <table className="w-full text-left text-sm">
            <thead>
              <tr className="border-b">
                <th className="py-2">principal</th>
                <th>{scoped ? 'Through agent' : 'secrets_ref'}</th>
                <th>updated</th>
                <th />
              </tr>
            </thead>
            <tbody>
              {(list.data?.overlays || []).map((row) => (
                <tr key={row.id || row.principal_id} className="border-b">
                  <td className="py-2" title={row.principal_id}>
                    {row.on_behalf_of ? `${row.on_behalf_of} · via ${agentName(row.via_source_meta_id)}` : row.principal_id}
                  </td>
                  <td className="font-mono text-xs">
                    {scoped
                      ? row.via_source_meta_id
                        ? agentName(row.via_source_meta_id)
                        : '— (direct)'
                      : row.secrets_ref || '—'}
                  </td>
                  <td className="whitespace-nowrap text-xs text-neutral-600">{row.updated_at || '—'}</td>
                  <td className="space-x-2 text-right">
                    <Button type="button" size="sm" variant="outline" onClick={() => openEdit(row)}>
                      Edit
                    </Button>
                    <Button
                      type="button"
                      size="sm"
                      variant="destructive"
                      onClick={() => {
                        setCurrent(row);
                        setDeletePrincipal(row.principal_id);
                        setDeleteOpen(true);
                      }}
                    >
                      Delete
                    </Button>
                  </td>
                </tr>
              ))}
              {sourceId && (list.data?.overlays || []).length === 0 && !list.isLoading && (
                <tr>
                  <td colSpan={4} className="py-3 text-neutral-500">
                    No overlays for this source.
                  </td>
                </tr>
              )}
            </tbody>
          </table>
        </div>
        <p className="text-xs text-neutral-500">
          New overlay seeds Config keys from the source. Blank values are omitted on save (inherit). Edit
          opens the drawer; Delete asks for a reason.
        </p>

        <Drawer
          open={drawer != null}
          title={drawer === 'edit' ? 'Edit overlay' : 'New overlay'}
          size="xl"
          onClose={closeDrawer}
          footer={
            <div className="flex justify-end gap-2">
              <Button type="button" variant="outline" onClick={closeDrawer}>
                Cancel
              </Button>
              <Button
                type="button"
                disabled={upsert.isPending || !principalId}
                onClick={() => upsert.mutate()}
              >
                {upsert.isPending ? 'Saving…' : 'Save'}
              </Button>
            </div>
          }
        >
          <div className="space-y-3">
            <div className="space-y-1">
              <Label htmlFor="ov-principal">Principal</Label>
              <Input
                id="ov-principal"
                value={principalId}
                disabled={drawer === 'edit'}
                onChange={(e) => setPrincipalId(e.target.value)}
              />
            </div>
            {scoped ? (
              <>
                {selectedSource?.kind === 'mcp' && (
                  <div className="space-y-1">
                    <Label htmlFor="ov-via">Through agent</Label>
                    <select
                      id="ov-via"
                      className="h-9 w-full rounded-md border bg-white px-2 text-sm"
                      disabled={drawer === 'edit'}
                      value={viaAgentId}
                      onChange={(e) => setViaAgentId(e.target.value)}
                    >
                      <option value="">(none — the principal calls this MCP directly)</option>
                      {sources.data
                        ?.filter((s) => s.kind === 'agent' && s.status !== 'retired')
                        .map((s) => (
                          <option key={s.id} value={s.id}>
                            {formatSourceLabel(s)}
                          </option>
                        ))}
                    </select>
                  </div>
                )}
                {fields.map((f) => (
                  <p key={f.name} className="text-xs">
                    {f.name} · {f.secret ? 'Personal Secret ID (UUID)' : f.type}
                  </p>
                ))}
              </>
            ) : Array.isArray(sourceDetail.data?.inputs) ? (
              <p
                id="ov-secrets-inputs"
                className="rounded-md border border-neutral-200 bg-neutral-50 px-3 py-2 text-xs text-neutral-600"
              >
                This bundle declares input items — secrets come from the admin value or the user&apos;s own
                binding, not from overlays (secrets_ref hidden).
              </p>
            ) : (
              <SecretsRefField value={secretsRef} onChange={setSecretsRef} />
            )}
            <ConfigEntriesEditor
              id="ov-config"
              label={scoped ? 'Bindings' : 'Config overrides'}
              entries={entries}
              onChange={setEntries}
              hint={
                scoped
                  ? 'Blank values inherit bundle defaults. Enter secret IDs only.'
                  : 'Keys prefilled from source Config. Leave value blank to drop the key on save (inherit source). Fill only keys to override. No runtime key. secrets_ref is separate.'
              }
            />
          </div>
        </Drawer>

        <ConfirmDialog
          open={deleteOpen}
          title="Delete overlay?"
          description={
            <div className="space-y-1">
              <p>
                Principal <span className="font-medium">{deletePrincipal || '(none)'}</span>
              </p>
              {selectedSource ? (
                <p className="text-xs text-neutral-500">{formatSourceLabel(selectedSource)}</p>
              ) : null}
            </div>
          }
          confirmLabel="Delete"
          requireReason
          destructive
          confirming={remove.isPending}
          onCancel={() => !remove.isPending && setDeleteOpen(false)}
          onConfirm={(reason) => {
            if (reason) remove.mutate(reason);
          }}
        />
      </CardContent>
    </Card>
  );
}
