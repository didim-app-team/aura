import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { useAdminApi } from '@/hooks/use-admin-api';
import { formatApiError } from '@/lib/errors';
import { useSession } from '@/stores/session';
import { useToast } from '@/stores/toast';

type SecretItem = {
  name?: string;
  secrets_ref?: string;
  keys?: string[];
};

type SecretsList = { items?: SecretItem[] };

export function SecretsPage() {
  const api = useAdminApi();
  const tenantId = useSession((s) => s.tenantId);
  const pushToast = useToast((s) => s.push);
  const qc = useQueryClient();
  const [name, setName] = useState('');
  const [keyName, setKeyName] = useState('token');
  const [value, setValue] = useState('');
  const [testResult, setTestResult] = useState<string | null>(null);

  const list = useQuery({
    queryKey: ['secrets'],
    enabled: !!tenantId,
    queryFn: async () => {
      const r = await api.get<SecretsList>('/v1/secrets');
      if (r.status >= 400) throw new Error(formatApiError(r));
      return r.body;
    },
  });

  const upsert = useMutation({
    mutationFn: async () => {
      const secretName = name.trim();
      const kn = keyName.trim() || 'token';
      if (!secretName) throw new Error('name_required');
      if (!value) throw new Error('value_required');
      const r = await api.put(`/v1/secrets/${encodeURIComponent(secretName)}`, {
        data: { [kn]: value },
        reason: 'admin secrets page',
      });
      if (r.status >= 400) throw new Error(formatApiError(r));
      return r.body;
    },
    onSuccess: () => {
      pushToast('Secret saved', 'success');
      setValue('');
      setTestResult(
        'Upsert OK — remote MCP ping is not wired yet; use overlays secrets_ref to bind.',
      );
      qc.invalidateQueries({ queryKey: ['secrets'] });
    },
    onError: (e) => {
      setTestResult(null);
      pushToast(formatApiError(e), 'error');
    },
  });

  if (!tenantId) {
    return <p className="text-sm text-neutral-600">Select a tenant first.</p>;
  }

  const items = list.data?.items || [];

  return (
    <div className="space-y-4">
      <Card>
        <CardHeader>
          <CardTitle>Secrets (MCP / API keys)</CardTitle>
        </CardHeader>
        <CardContent className="space-y-3">
          <p className="text-sm text-neutral-600">
            Write-only upsert into managed K8s Secrets. Values are never re-read. Chat
            builder only selects tools — keys stay here.
          </p>
          <div className="grid gap-3 md:grid-cols-3">
            <div>
              <Label htmlFor="sec-name">Secret name</Label>
              <Input
                id="sec-name"
                value={name}
                onChange={(e) => setName(e.target.value)}
                placeholder="aura-naver-search"
              />
            </div>
            <div>
              <Label htmlFor="sec-key">Key</Label>
              <Input
                id="sec-key"
                value={keyName}
                onChange={(e) => setKeyName(e.target.value)}
                placeholder="token"
              />
            </div>
            <div>
              <Label htmlFor="sec-val">Value</Label>
              <Input
                id="sec-val"
                type="password"
                value={value}
                onChange={(e) => setValue(e.target.value)}
                placeholder="••••••••"
              />
            </div>
          </div>
          <div className="flex flex-wrap gap-2">
            <Button
              type="button"
              disabled={upsert.isPending}
              onClick={() => upsert.mutate()}
            >
              Save / rotate
            </Button>
            <Button
              type="button"
              variant="outline"
              disabled={upsert.isPending}
              onClick={() => {
                setTestResult(null);
                upsert.mutate();
              }}
            >
              Connection test (save)
            </Button>
          </div>
          {testResult ? (
            <p className="text-sm text-emerald-700" role="status">
              {testResult}
            </p>
          ) : null}
        </CardContent>
      </Card>

      <Card>
        <CardHeader className="flex flex-row items-center justify-between space-y-0">
          <CardTitle>Registered secrets</CardTitle>
          <Button type="button" variant="outline" size="sm" onClick={() => list.refetch()}>
            Refresh
          </Button>
        </CardHeader>
        <CardContent>
          {list.isError && (
            <p className="text-sm text-red-600">{formatApiError(list.error)}</p>
          )}
          {items.length === 0 ? (
            <p className="text-sm text-neutral-500">No secrets listed.</p>
          ) : (
            <ul className="divide-y text-sm">
              {items.map((it) => (
                <li key={it.secrets_ref || it.name} className="flex justify-between gap-2 py-2">
                  <span className="font-mono text-xs">
                    {it.secrets_ref || it.name}
                  </span>
                  <span className="text-neutral-500">
                    {(it.keys || []).join(', ') || '—'}
                  </span>
                </li>
              ))}
            </ul>
          )}
        </CardContent>
      </Card>
    </div>
  );
}
