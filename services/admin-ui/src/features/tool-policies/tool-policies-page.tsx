import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';
import { ConfirmDialog } from '@/components/confirm-dialog';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { useAdminApi } from '@/hooks/use-admin-api';
import { formatApiError } from '@/lib/errors';
import {
  annotationHints,
  editableRow,
  effectiveFor,
  MODES,
  policyToolNames,
  RISKS,
  type EffectivePolicies,
  type ListedTool,
  type PolicyMode,
  type PolicyRisk,
  type ToolPolicyRow,
} from '@/lib/tool-policies';
import { cn } from '@/lib/utils';
import { useSession } from '@/stores/session';
import { useToast } from '@/stores/toast';

type SourceRow = { id: string; kind: string; name: string; version: string; status: string };
type PolicyList = { items: ToolPolicyRow[]; effective?: EffectivePolicies };
type Draft = { mode: PolicyMode; risk: PolicyRisk; timeout_s: number };

const selectClass = 'h-9 rounded-md border border-neutral-300 bg-white px-2 text-sm';
const modeClass: Record<PolicyMode, string> = {
  auto: 'border-neutral-200 bg-neutral-100 text-neutral-700',
  required: 'border-amber-200 bg-amber-50 text-amber-800',
  deny: 'border-red-200 bg-red-50 text-red-700',
};

export function ToolPoliciesPage() {
  const api = useAdminApi();
  const tenantId = useSession((s) => s.tenantId);
  const pushToast = useToast((s) => s.push);
  const qc = useQueryClient();
  const [sourceId, setSourceId] = useState('');
  const [thisVersionOnly, setThisVersionOnly] = useState(false);
  const [extraTool, setExtraTool] = useState('');
  const [deleting, setDeleting] = useState<ToolPolicyRow | null>(null);

  const sources = useQuery({
    queryKey: ['sources', tenantId],
    enabled: !!tenantId,
    queryFn: async () => {
      const r = await api.get<{ sources: SourceRow[] }>('/v1/sources');
      if (r.status >= 400) throw new Error(formatApiError(r));
      return r.body.sources || [];
    },
  });
  const servers = (sources.data || []).filter((s) => s.kind === 'mcp' && s.status === 'active');
  const source = servers.find((s) => s.id === sourceId);
  const server = source?.name ?? '';
  const version = source?.version ?? '';

  const policies = useQuery({
    queryKey: ['tool-policies', tenantId, server, version],
    enabled: !!tenantId && !!source,
    queryFn: async () => {
      const r = await api.get<PolicyList>('/v1/tool-policies', { server, version });
      if (r.status >= 400) throw new Error(formatApiError(r));
      return r.body;
    },
  });

  const tools = useQuery({
    queryKey: ['mcp-tools', tenantId, server, version],
    enabled: !!tenantId && !!source,
    retry: false,
    queryFn: async () => {
      const r = await api.get<{ tools: ListedTool[] }>('/v1/mcp-tools', { server, version });
      if (r.status >= 400) throw new Error(formatApiError(r));
      return r.body.tools || [];
    },
  });

  const refresh = () => qc.invalidateQueries({ queryKey: ['tool-policies', tenantId] });

  const put = useMutation({
    mutationFn: async (body: Draft & { tool: string }) => {
      const r = await api.put('/v1/tool-policies', {
        server,
        ...(thisVersionOnly ? { version } : {}),
        ...body,
      });
      if (r.status >= 400) throw new Error(formatApiError(r));
    },
    onSuccess: () => {
      pushToast('Policy saved', 'success');
      setExtraTool('');
      void refresh();
    },
    onError: (e) => pushToast(formatApiError(e), 'error'),
  });

  const remove = useMutation({
    mutationFn: async ({ id, reason }: { id: string; reason: string }) => {
      const r = await api.delete(`/v1/tool-policies/${encodeURIComponent(id)}`, { reason });
      if (r.status >= 400) throw new Error(formatApiError(r));
    },
    onSuccess: () => {
      pushToast('Policy deleted', 'success');
      setDeleting(null);
      void refresh();
    },
    onError: (e) => pushToast(formatApiError(e), 'error'),
  });

  if (!tenantId) {
    return <p className="text-sm text-neutral-600">Select a tenant first.</p>;
  }

  const rows = policies.data?.items || [];
  const listed = tools.data || [];
  const scopeVersion = thisVersionOnly ? version : null;

  return (
    <Card>
      <CardHeader>
        <CardTitle>Tool policies</CardTitle>
      </CardHeader>
      <CardContent className="space-y-4">
        <p className="text-sm text-neutral-600">
          Decide which MCP tools need a person&apos;s approval before they run. The strictest of the
          platform and tenant policy applies. A tool without a policy runs without approval.
        </p>
        <div className="flex flex-wrap items-end gap-3">
          <div className="space-y-1">
            <Label htmlFor="policy-server">MCP server</Label>
            <select
              id="policy-server"
              className={selectClass}
              value={sourceId}
              onChange={(e) => setSourceId(e.target.value)}
            >
              <option value="">(select server)</option>
              {servers.map((s) => (
                <option key={s.id} value={s.id}>
                  {s.name} @ {s.version}
                </option>
              ))}
            </select>
          </div>
          <label className="flex h-9 items-center gap-2 text-sm">
            <input
              type="checkbox"
              checked={thisVersionOnly}
              onChange={(e) => setThisVersionOnly(e.target.checked)}
            />
            Edit this version only (otherwise every version, including new ones)
          </label>
        </div>

        {sources.isError && <p className="text-sm text-red-600">{formatApiError(sources.error)}</p>}
        {policies.isError && (
          <p className="text-sm text-red-600">{formatApiError(policies.error)}</p>
        )}
        {source && tools.isError && (
          <p className="text-sm text-amber-700">
            Could not list this server&apos;s tools ({formatApiError(tools.error)}). Add a tool by name
            below.
          </p>
        )}

        {source && policies.data ? (
          <>
            <div className="overflow-auto">
              <table className="w-full text-left text-sm">
                <thead>
                  <tr className="border-b">
                    <th className="py-2">tool</th>
                    <th>applies now</th>
                    <th>mode</th>
                    <th>risk</th>
                    <th>wait (s)</th>
                    <th />
                  </tr>
                </thead>
                <tbody>
                  {policyToolNames(listed, rows).map((name) => {
                    const own = editableRow(rows, name, scopeVersion);
                    return (
                      <PolicyRow
                        key={`${name}|${scopeVersion}|${own ? `${own.id}|${own.mode}|${own.risk}|${own.timeout_s}` : ''}`}
                        name={name}
                        tool={listed.find((t) => t.name === name)}
                        rows={rows.filter((r) => r.tool === name)}
                        own={own}
                        effective={effectiveFor(policies.data.effective, name).mode}
                        saving={put.isPending}
                        onSave={(draft) => put.mutate({ tool: name, ...draft })}
                        onDelete={setDeleting}
                      />
                    );
                  })}
                </tbody>
              </table>
            </div>
            <form
              className="flex flex-wrap items-end gap-2"
              onSubmit={(e) => {
                e.preventDefault();
                const tool = extraTool.trim();
                if (tool) put.mutate({ tool, mode: 'required', risk: 'medium', timeout_s: 60 });
              }}
            >
              <div className="space-y-1">
                <Label htmlFor="policy-extra-tool">Add a tool by name</Label>
                <Input
                  id="policy-extra-tool"
                  value={extraTool}
                  onChange={(e) => setExtraTool(e.target.value)}
                  placeholder="send_email"
                />
              </div>
              <Button type="submit" variant="outline" disabled={!extraTool.trim() || put.isPending}>
                Require approval
              </Button>
            </form>
          </>
        ) : null}

        <ConfirmDialog
          open={!!deleting}
          title="Delete this policy?"
          description={
            <p>
              {deleting?.server} · {deleting?.tool} · {deleting?.version ?? 'every version'} (
              {deleting?.mode})
            </p>
          }
          confirmLabel="Delete"
          requireReason
          destructive
          confirming={remove.isPending}
          onCancel={() => !remove.isPending && setDeleting(null)}
          onConfirm={(reason) => {
            if (reason && deleting) remove.mutate({ id: deleting.id, reason });
          }}
        />
      </CardContent>
    </Card>
  );
}

function PolicyRow({
  name,
  tool,
  rows,
  own,
  effective,
  saving,
  onSave,
  onDelete,
}: {
  name: string;
  tool?: ListedTool;
  rows: ToolPolicyRow[];
  own?: ToolPolicyRow;
  effective: PolicyMode;
  saving: boolean;
  onSave: (draft: Draft) => void;
  onDelete: (row: ToolPolicyRow) => void;
}) {
  const [draft, setDraft] = useState<Draft>({
    mode: own?.mode ?? 'auto',
    risk: own?.risk ?? 'medium',
    timeout_s: own?.timeout_s ?? 60,
  });
  const others = rows.filter((r) => r !== own);
  const validWait =
    Number.isInteger(draft.timeout_s) && draft.timeout_s >= 10 && draft.timeout_s <= 600;
  const label = name === '*' ? 'every tool (*)' : name;
  return (
    <tr className="border-b align-top">
      <td className="max-w-xs py-2 pr-2">
        <div className="font-medium">{label}</div>
        {tool?.description ? (
          <div className="line-clamp-2 text-xs text-neutral-500">{tool.description}</div>
        ) : null}
        {tool && annotationHints(tool).length > 0 ? (
          <div className="mt-1 flex gap-1" title="Claimed by the MCP author. Not used to decide anything.">
            {annotationHints(tool).map((h) => (
              <span key={h} className="rounded border border-neutral-200 px-1.5 text-xs text-neutral-600">
                {h}
              </span>
            ))}
          </div>
        ) : null}
        {others.map((r) => (
          <div key={r.id} className="mt-1 text-xs text-neutral-500">
            {r.scope} · {r.version ?? 'every version'}: {r.mode}
            {r.editable ? null : ' (read-only)'}
          </div>
        ))}
      </td>
      <td className="py-2">
        <span className={cn('rounded-full border px-2 py-0.5 text-xs font-medium', modeClass[effective])}>
          {effective}
        </span>
      </td>
      <td className="py-1">
        <select
          aria-label={`Mode for ${label}`}
          className={selectClass}
          value={draft.mode}
          onChange={(e) => setDraft({ ...draft, mode: e.target.value as PolicyMode })}
        >
          {MODES.map((m) => (
            <option key={m}>{m}</option>
          ))}
        </select>
      </td>
      <td className="py-1">
        <select
          aria-label={`Risk for ${label}`}
          className={selectClass}
          value={draft.risk}
          onChange={(e) => setDraft({ ...draft, risk: e.target.value as PolicyRisk })}
        >
          {RISKS.map((m) => (
            <option key={m}>{m}</option>
          ))}
        </select>
      </td>
      <td className="py-1">
        <Input
          type="number"
          min={10}
          max={600}
          aria-label={`Wait for ${label}`}
          className="w-20"
          value={draft.timeout_s}
          onChange={(e) => setDraft({ ...draft, timeout_s: Number(e.target.value) })}
        />
      </td>
      <td className="space-x-1 py-1 text-right whitespace-nowrap">
        <Button type="button" size="sm" disabled={saving || !validWait} onClick={() => onSave(draft)}>
          Save
        </Button>
        {own ? (
          <Button type="button" size="sm" variant="outline" onClick={() => onDelete(own)}>
            Delete
          </Button>
        ) : null}
      </td>
    </tr>
  );
}
