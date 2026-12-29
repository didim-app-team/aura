import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useMemo, useState } from 'react';
import { Link, useNavigate, useSearchParams } from 'react-router-dom';
import { ConfirmDialog } from '@/components/confirm-dialog';
import { CopyableId } from '@/components/copyable-id';
import { Drawer } from '@/components/drawer';
import { ScanLabel, ScanResultView } from '@/components/scan-result';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { RowMenu } from '@/components/row-menu';
import { EgressHostsField } from '@/components/egress-hosts-field';
import { useAdminApi } from '@/hooks/use-admin-api';
import {
  triggerBundleDownload,
  type BundleDownloadBody,
} from '@/lib/bundle-download';
import { scanTargets, type ScanResult, type ScanSummary } from '@/lib/bundle-scan';
import { formatSourceLabel } from '@/lib/display';
import { formatEgressText, parseEgressText } from '@/lib/egress-hosts';
import { formatApiError } from '@/lib/errors';
import { reasonSchema } from '@/lib/schemas';
import {
  formatRetireDependent,
  parseSourceInUse,
  type RetireDependent,
} from '@/lib/retire-dependents';
import { filterSources } from '@/lib/source-filter';
import { cn } from '@/lib/utils';
import { useSession } from '@/stores/session';
import { useToast } from '@/stores/toast';
import { SourceDetailDrawer } from './source-detail-drawer';

type SourceRow = {
  id: string;
  kind: string;
  name: string;
  /** Name given in the Chat builder; `name` is then a generated slug. */
  display_name?: string;
  version: string;
  runtime: string;
  status: string;
  checksum?: string;
  created_at?: string;
  catalog?: string;
};

type ScanBody = { source_id: string; scannable: boolean; scan: ScanResult | null };

type PendingAction =
  | { type: 'activate'; source: SourceRow }
  | { type: 'retire'; source: SourceRow; dependents?: RetireDependent[] }
  | null;

type TimelineKey = { kind: string; name: string } | null;

export function SourcesPage() {
  const api = useAdminApi();
  const tenantId = useSession((s) => s.tenantId);
  const qc = useQueryClient();
  const navigate = useNavigate();
  const pushToast = useToast((s) => s.push);
  const [searchParams, setSearchParams] = useSearchParams();
  const [pending, setPending] = useState<PendingAction>(null);
  const [statusFilter, setStatusFilter] = useState<string>(
    searchParams.get('status') || ''
  );
  const [kindFilter, setKindFilter] = useState<string>(searchParams.get('kind') || '');
  const [nameFilter, setNameFilter] = useState<string>(searchParams.get('name') || '');
  const [egress, setEgress] = useState<{ source: SourceRow; text: string } | null>(null);
  const [timeline, setTimeline] = useState<TimelineKey>(null);
  const [detailSource, setDetailSource] = useState<SourceRow | null>(null);
  const [scanSource, setScanSource] = useState<SourceRow | null>(null);

  const focusId = searchParams.get('focus') || '';

  const list = useQuery({
    queryKey: ['sources', tenantId],
    enabled: !!tenantId,
    queryFn: async () => {
      const r = await api.get<{ sources: SourceRow[] }>('/v1/sources');
      if (r.status >= 400) throw new Error(formatApiError(r));
      return r.body.sources || [];
    },
  });

  const versions = useQuery({
    queryKey: ['source-versions', tenantId, timeline?.kind, timeline?.name],
    enabled: !!tenantId && !!timeline,
    queryFn: async () => {
      if (!timeline) return [];
      const r = await api.get<{ sources: SourceRow[] }>(
        `/v1/sources/${encodeURIComponent(timeline.kind)}/${encodeURIComponent(timeline.name)}`
      );
      if (r.status >= 400) throw new Error(formatApiError(r));
      return r.body.sources || [];
    },
  });

  const scans = useQuery({
    queryKey: ['bundle-scans', tenantId],
    enabled: !!tenantId,
    queryFn: async () => {
      const r = await api.get<{ scans: (ScanSummary & { source_id: string })[] }>('/v1/bundle-scans');
      if (r.status >= 400) throw new Error(formatApiError(r));
      return new Map((r.body.scans || []).map((s) => [s.source_id, s]));
    },
  });

  const scanDetail = useQuery({
    queryKey: ['bundle-scan', tenantId, scanSource?.id],
    enabled: !!tenantId && !!scanSource,
    queryFn: async () => {
      const r = await api.get<ScanBody>(`/v1/sources/${encodeURIComponent(scanSource!.id)}/scan`);
      if (r.status >= 400) throw new Error(formatApiError(r));
      return r.body;
    },
  });

  const refreshScans = () => {
    qc.invalidateQueries({ queryKey: ['bundle-scans', tenantId] });
    qc.invalidateQueries({ queryKey: ['bundle-scan', tenantId] });
  };

  const scanOne = useMutation({
    mutationFn: async (id: string) => {
      const r = await api.post<ScanBody>(`/v1/sources/${encodeURIComponent(id)}/scan`);
      if (r.status >= 400) throw new Error(formatApiError(r));
    },
    onSuccess: refreshScans,
    onError: (e) => pushToast(formatApiError(e), 'error'),
  });

  // One request at a time: the server scans one bundle at a time.
  const scanActive = useMutation({
    mutationFn: async (targets: SourceRow[]) => {
      let scanned = 0;
      let failed = 0;
      for (const t of targets) {
        const r = await api.post<ScanBody & { error?: string }>(`/v1/sources/${encodeURIComponent(t.id)}/scan`);
        if (r.status < 400) scanned += 1;
        else if (r.body?.error !== 'bundle_not_scannable') failed += 1;
      }
      return { scanned, failed };
    },
    onSuccess: ({ scanned, failed }) =>
      pushToast(
        failed ? `Scanned ${scanned}, ${failed} request(s) failed` : `Scanned ${scanned} active bundle(s)`,
        failed ? 'error' : 'success'
      ),
    onError: (e) => pushToast(formatApiError(e), 'error'),
    onSettled: refreshScans,
  });

  const filtered = useMemo(
    () =>
      filterSources(list.data || [], {
        status: statusFilter,
        kind: kindFilter,
        name: nameFilter,
      }),
    [list.data, statusFilter, kindFilter, nameFilter]
  );

  function syncFilters(nextStatus: string, nextKind: string, nextName: string) {
    setStatusFilter(nextStatus);
    setKindFilter(nextKind);
    setNameFilter(nextName);
    const next = new URLSearchParams(searchParams);
    if (nextStatus) next.set('status', nextStatus);
    else next.delete('status');
    if (nextKind) next.set('kind', nextKind);
    else next.delete('kind');
    if (nextName.trim()) next.set('name', nextName.trim());
    else next.delete('name');
    setSearchParams(next, { replace: true });
  }

  const activate = useMutation({
    mutationFn: async (id: string) => {
      const r = await api.post(`/v1/sources/${id}/activate`);
      if (r.status >= 400) throw new Error(formatApiError(r));
      return r.body;
    },
    onSuccess: () => {
      pushToast('Source activated', 'success');
      setPending(null);
      refreshScans();
      qc.invalidateQueries({ queryKey: ['sources', tenantId] });
      qc.invalidateQueries({ queryKey: ['source-versions', tenantId] });
    },
    onError: (e) => pushToast(formatApiError(e), 'error'),
  });

  const retire = useMutation({
    mutationFn: async ({
      source,
      reason,
      force,
    }: {
      source: SourceRow;
      reason: string;
      force?: boolean;
    }) => {
      const parsed = reasonSchema.parse({ reason });
      const r = await api.post(`/v1/sources/${source.id}/retire`, {
        ...parsed,
        ...(force ? { force: true } : {}),
      });
      // Agents still pin this version: keep the dialog open, list them, offer "Retire anyway".
      const dependents = r.status === 409 ? parseSourceInUse(r.body) : null;
      if (dependents) return { source, dependents };
      if (r.status >= 400) throw new Error(formatApiError(r));
      return { source, dependents: null };
    },
    onSuccess: ({ source, dependents }) => {
      if (dependents) {
        pushToast(`In use by ${dependents.length} agent(s)`, 'error');
        setPending({ type: 'retire', source, dependents });
        return;
      }
      pushToast('Source retired', 'success');
      setPending(null);
      qc.invalidateQueries({ queryKey: ['sources', tenantId] });
      qc.invalidateQueries({ queryKey: ['source-versions', tenantId] });
    },
    onError: (e) => pushToast(formatApiError(e), 'error'),
  });

  // The list has no addresses: read them first, so saving never drops one unseen.
  const openEgress = useMutation({
    mutationFn: async (source: SourceRow) => {
      const r = await api.get<{ source: { egress_hosts?: string[] | null } }>(
        `/v1/sources/${encodeURIComponent(source.id)}`
      );
      if (r.status >= 400) throw new Error(formatApiError(r));
      return { source, text: formatEgressText(r.body.source.egress_hosts) };
    },
    onSuccess: setEgress,
    onError: (e) => pushToast(formatApiError(e), 'error'),
  });

  const saveEgress = useMutation({
    mutationFn: async ({ source, text }: { source: SourceRow; text: string }) => {
      const r = await api.put(`/v1/sources/${encodeURIComponent(source.id)}/egress`, {
        egress_hosts: parseEgressText(text),
      });
      if (r.status >= 400) throw new Error(formatApiError(r));
    },
    onSuccess: () => {
      pushToast('External addresses saved', 'success');
      setEgress(null);
      refreshScans();
    },
    onError: (e) => pushToast(formatApiError(e), 'error'),
  });

  const download = useMutation({
    mutationFn: async (id: string) => {
      const r = await api.get<BundleDownloadBody>(`/v1/sources/${encodeURIComponent(id)}/bundle`);
      if (r.status >= 400) throw new Error(formatApiError(r));
      triggerBundleDownload(r.body);
      return r.body;
    },
    onSuccess: (body) => {
      pushToast(`Downloaded ${body.filename || 'bundle'}`, 'success');
    },
    onError: (e) => pushToast(formatApiError(e), 'error'),
  });

  if (!tenantId) {
    return <p className="text-sm text-neutral-600">Select a tenant first.</p>;
  }

  const confirming = activate.isPending || retire.isPending;

  return (
    <div className="space-y-4">
      <Card>
        <CardHeader className="flex flex-row items-center justify-between gap-2 space-y-0">
          <CardTitle>Sources</CardTitle>
          <div className="flex gap-2">
            <Button
              id="btn-scan-active"
              size="sm"
              variant="outline"
              type="button"
              disabled={scanActive.isPending || !scanTargets(list.data || []).length}
              onClick={() => scanActive.mutate(scanTargets(list.data || []))}
            >
              {scanActive.isPending ? 'Scanning…' : 'Scan active bundles'}
            </Button>
            <Link
              id="btn-create-source"
              to="/bundles"
              className="inline-flex h-8 items-center justify-center rounded-md bg-neutral-900 px-3 text-xs font-medium text-white hover:bg-neutral-800"
            >
              Create
            </Link>
          </div>
        </CardHeader>
        <CardContent className="space-y-4">
          <div className="flex flex-wrap gap-3">
            <div className="space-y-1">
              <Label htmlFor="filter-status">Status</Label>
              <select
                id="filter-status"
                className="h-9 rounded-md border border-neutral-300 bg-white px-2 text-sm"
                value={statusFilter}
                onChange={(e) => syncFilters(e.target.value, kindFilter, nameFilter)}
              >
                <option value="">all</option>
                <option value="pending">pending</option>
                <option value="active">active</option>
                <option value="retired">retired</option>
              </select>
            </div>
            <div className="space-y-1">
              <Label htmlFor="filter-kind">Kind</Label>
              <select
                id="filter-kind"
                className="h-9 rounded-md border border-neutral-300 bg-white px-2 text-sm"
                value={kindFilter}
                onChange={(e) => syncFilters(statusFilter, e.target.value, nameFilter)}
              >
                <option value="">all</option>
                <option value="agent">agent</option>
                <option value="mcp">mcp</option>
              </select>
            </div>
            <div className="space-y-1">
              <Label htmlFor="filter-name">Name</Label>
              <Input
                id="filter-name"
                type="search"
                className="w-64"
                placeholder="Search name"
                value={nameFilter}
                onChange={(e) => syncFilters(statusFilter, kindFilter, e.target.value)}
              />
            </div>
          </div>
          {list.isError && (
            <p className="text-sm text-red-600">{formatApiError(list.error)}</p>
          )}
          {scans.isError && (
            <p className="text-sm text-red-600">Scan results: {formatApiError(scans.error)}</p>
          )}
          <div className="overflow-auto">
            <table className="w-full text-left text-sm [&_td]:pr-4 [&_th]:pr-4 [&_td:last-child]:pr-0">
              <thead>
                <tr className="border-b">
                  <th className="py-2">kind</th>
                  <th>name</th>
                  <th>version</th>
                  <th>runtime</th>
                  <th>status</th>
                  <th>scan</th>
                  <th>id</th>
                  <th />
                </tr>
              </thead>
              <tbody>
                {filtered.map((s) => (
                  <tr
                    key={s.id}
                    className={cn(
                      'border-b',
                      focusId === s.id && 'bg-amber-50'
                    )}
                  >
                    <td className="py-2">{s.kind}</td>
                    <td className="min-w-48">
                      <button
                        type="button"
                        className="text-left underline-offset-2 hover:underline"
                        title="Source details"
                        onClick={() => setDetailSource(s)}
                      >
                        {s.display_name || s.name}
                      </button>
                      {s.display_name && s.display_name !== s.name ? (
                        <div className="text-xs text-neutral-500">{s.name}</div>
                      ) : null}
                    </td>
                    <td className="whitespace-nowrap">{s.version}</td>
                    <td>{s.runtime}</td>
                    <td>{s.status}</td>
                    <td>
                      {s.runtime === 'custom' || s.catalog === 'platform' || !scans.data ? (
                        <span className="text-neutral-400">-</span>
                      ) : (
                        <button
                          type="button"
                          className="underline-offset-2 hover:underline"
                          title="Scan result"
                          onClick={() => setScanSource(s)}
                        >
                          <ScanLabel scan={scans.data.get(s.id)} />
                        </button>
                      )}
                    </td>
                    <td>
                      <CopyableId value={s.id} />
                    </td>
                    <td>
                      <div className="flex justify-end gap-2">
                        {s.status === 'pending' && (
                          <Button
                            id="btn-activate"
                            size="sm"
                            type="button"
                            onClick={() => setPending({ type: 'activate', source: s })}
                          >
                            Activate
                          </Button>
                        )}
                        <Link
                          to={`/bundles?from=${encodeURIComponent(s.id)}`}
                          className="inline-flex h-8 items-center whitespace-nowrap rounded-md border border-neutral-300 bg-white px-3 text-xs hover:bg-neutral-50"
                          title="Prefill Bundles for a new version"
                        >
                          New version
                        </Link>
                        <RowMenu
                          label={`More actions for ${s.display_name || s.name} ${s.version}`}
                          items={[
                            { label: 'Timeline', onSelect: () => setTimeline({ kind: s.kind, name: s.name }) },
                            ...(s.runtime !== 'custom'
                              ? [
                                  {
                                    label: 'Download',
                                    disabled: download.isPending,
                                    onSelect: () => download.mutate(s.id),
                                  },
                                ]
                              : []),
                            {
                              label: 'Overlays',
                              onSelect: () => navigate(`/overlays?source=${encodeURIComponent(s.id)}`),
                            },
                            ...(s.status !== 'retired'
                              ? [
                                  {
                                    label: 'Addresses',
                                    disabled: openEgress.isPending,
                                    onSelect: () => openEgress.mutate(s),
                                  },
                                ]
                              : []),
                            ...(s.status === 'active'
                              ? [
                                  {
                                    label: 'Retire',
                                    danger: true,
                                    onSelect: () => setPending({ type: 'retire', source: s }),
                                  },
                                ]
                              : []),
                          ]}
                        />
                      </div>
                    </td>
                  </tr>
                ))}
                {list.data && filtered.length === 0 ? (
                  <tr>
                    <td colSpan={8} className="py-4 text-neutral-500">
                      No matching sources.
                    </td>
                  </tr>
                ) : null}
              </tbody>
            </table>
          </div>
        </CardContent>
      </Card>

      {timeline ? (
        // Source names have no length limit: let a long title wrap inside the Drawer.
        <div className="[&_#drawer-title]:wrap-anywhere">
          <Drawer
            open
            size="md"
            title={`Timeline · ${timeline.kind}/${timeline.name}`}
            onClose={() => setTimeline(null)}
          >
            {versions.isError ? (
              <p className="text-sm text-red-600">{formatApiError(versions.error)}</p>
            ) : !versions.data ? (
              <p className="text-sm text-neutral-500">Loading…</p>
            ) : versions.data.length === 0 ? (
              <p className="text-sm text-neutral-500">No versions.</p>
            ) : (
              <ol className="ml-1 space-y-2 wrap-anywhere border-l border-neutral-200 pl-4">
                {versions.data.map((v) => (
                  <li key={v.id} className="relative text-sm">
                    <span className="absolute -left-[1.15rem] top-1.5 h-2 w-2 rounded-full bg-neutral-400" />
                    <div className="flex flex-wrap items-baseline gap-2">
                      <span className="font-medium">{v.version}</span>
                      <span className="text-neutral-500">{v.status}</span>
                      <CopyableId value={v.id} />
                    </div>
                    <p className="text-xs text-neutral-500">{v.created_at || ''}</p>
                  </li>
                ))}
              </ol>
            )}
          </Drawer>
        </div>
      ) : null}

      {detailSource ? (
        <SourceDetailDrawer key={detailSource.id} source={detailSource} onClose={() => setDetailSource(null)} />
      ) : null}

      <Drawer
        open={!!scanSource}
        size="lg"
        title={scanSource ? `Bundle scan · ${formatSourceLabel(scanSource)}` : ''}
        onClose={() => setScanSource(null)}
        footer={
          scanDetail.data?.scannable ? (
            <Button
              size="sm"
              type="button"
              disabled={scanOne.isPending}
              onClick={() => scanSource && scanOne.mutate(scanSource.id)}
            >
              {scanOne.isPending ? 'Scanning…' : scanDetail.data.scan ? 'Scan again' : 'Scan now'}
            </Button>
          ) : null
        }
      >
        {scanDetail.isError ? (
          <p className="text-sm text-red-600">{formatApiError(scanDetail.error)}</p>
        ) : scanDetail.isLoading || !scanDetail.data ? (
          <p className="text-sm text-neutral-500">Loading…</p>
        ) : scanDetail.data.scannable ? (
          <ScanResultView scan={scanDetail.data.scan} />
        ) : (
          <p className="text-sm text-neutral-600">This source has no bundle files to scan.</p>
        )}
      </Drawer>

      <ConfirmDialog
        open={!!egress}
        title={egress ? `External addresses · ${formatSourceLabel(egress.source)}` : ''}
        description={
          egress ? (
            <EgressHostsField
              id="source-egress-hosts"
              value={egress.text}
              onChange={(text) => setEgress({ ...egress, text })}
              disabled={saveEgress.isPending}
            />
          ) : null
        }
        confirmLabel="Save"
        confirming={saveEgress.isPending}
        onCancel={() => !saveEgress.isPending && setEgress(null)}
        onConfirm={() => egress && saveEgress.mutate(egress)}
      />

      <ConfirmDialog
        open={pending?.type === 'activate'}
        title="Activate source?"
        description={
          pending?.type === 'activate' ? (
            <div className="space-y-1">
              <p>
                <span className="font-medium">{formatSourceLabel(pending.source)}</span>
              </p>
              <p className="font-mono text-xs text-neutral-500">
                {pending.source.checksum || 'server will re-check Garage sha256'}
              </p>
              {scans.data?.has(pending.source.id) ? (
                <p>
                  Bundle scan: <ScanLabel scan={scans.data.get(pending.source.id)} />
                </p>
              ) : null}
            </div>
          ) : null
        }
        confirmLabel="Activate"
        confirming={confirming}
        onCancel={() => !confirming && setPending(null)}
        onConfirm={() => {
          if (pending?.type === 'activate') activate.mutate(pending.source.id);
        }}
      />

      <ConfirmDialog
        open={pending?.type === 'retire'}
        title="Retire source?"
        description={
          pending?.type === 'retire' ? (
            <>
              <p>
                Resolve will stop serving{' '}
                <span className="font-medium">{formatSourceLabel(pending.source)}</span>.
                Status becomes retired (no hard delete).
              </p>
              {pending.dependents?.length ? (
                <div className="mt-3 rounded-md border border-red-200 bg-red-50 p-2 text-red-800" role="alert">
                  <p className="font-medium">
                    Still pinned by {pending.dependents.length} active agent(s) — they will fail when they call it:
                  </p>
                  <ul className="mt-1 list-disc pl-5">
                    {pending.dependents.map((d) => (
                      <li key={d.id}>{formatRetireDependent(d, tenantId ?? undefined)}</li>
                    ))}
                  </ul>
                </div>
              ) : null}
            </>
          ) : null
        }
        confirmLabel={
          pending?.type === 'retire' && pending.dependents?.length ? 'Retire anyway' : 'Retire'
        }
        requireReason
        destructive
        confirming={confirming}
        onCancel={() => !confirming && setPending(null)}
        onConfirm={(reason) => {
          if (pending?.type === 'retire' && reason) {
            retire.mutate({
              source: pending.source,
              reason,
              force: Boolean(pending.dependents?.length),
            });
          }
        }}
      />
    </div>
  );
}
