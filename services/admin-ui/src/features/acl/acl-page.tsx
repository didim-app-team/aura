import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useEffect, useMemo, useState } from 'react';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { useAdminApi } from '@/hooks/use-admin-api';
import { buildAuthHeaders, getApiBaseUrl } from '@/lib/api';
import { formatApiError } from '@/lib/errors';
import { useSession } from '@/stores/session';
import { useToast } from '@/stores/toast';

type Principal = {
  principal_id?: string;
  display_name?: string;
  email?: string | null;
};
type Group = { id?: string; name?: string };
type SourceRow = {
  id?: string;
  kind?: string;
  name?: string;
  version?: string;
  status?: string;
};
type AgentAcl = {
  kind?: string;
  visibility?: string | null;
  owner_principal?: string | null;
  group_id?: string | null;
};
type McpAcl = {
  kind?: string;
  grants?: Array<{
    id?: string;
    principal_id?: string | null;
    group_id?: string | null;
    visibility?: string | null;
  }>;
};

const PLATFORM_TENANT_ID =
  (typeof import.meta !== 'undefined' &&
    (import.meta as { env?: { VITE_AURA_PLATFORM_TENANT_ID?: string } }).env
      ?.VITE_AURA_PLATFORM_TENANT_ID) ||
  '00000000-0000-4000-a000-000000000001';

type AgentVis = 'private' | 'group' | 'tenant' | 'global';
type McpTarget = 'principal' | 'group' | 'tenant' | 'global';

type Tab = 'users' | 'groups' | 'grants';

export function AclPage() {
  const api = useAdminApi();
  const tenantId = useSession((s) => s.tenantId);
  const bearer = useSession((s) => s.bearer);
  const pushToast = useToast((s) => s.push);
  const qc = useQueryClient();
  const [tab, setTab] = useState<Tab>('users');

  const [principalId, setPrincipalId] = useState('');
  const [displayName, setDisplayName] = useState('');
  const [email, setEmail] = useState('');
  const [authUsername, setAuthUsername] = useState('');
  const [authPassword, setAuthPassword] = useState('');

  const [groupName, setGroupName] = useState('');
  const [selectedGroupId, setSelectedGroupId] = useState<string | null>(null);
  const [memberId, setMemberId] = useState('');

  const [selectedSourceId, setSelectedSourceId] = useState<string | null>(null);
  const [agentVis, setAgentVis] = useState<AgentVis>('private');
  const [agentOwner, setAgentOwner] = useState('');
  const [agentGroupId, setAgentGroupId] = useState('');
  const [mcpTarget, setMcpTarget] = useState<McpTarget>('principal');
  const [mcpValue, setMcpValue] = useState('');
  const isPlatformTenant = tenantId === PLATFORM_TENANT_ID;

  const authMode = useQuery({
    queryKey: ['auth-mode'],
    queryFn: async () => {
      const res = await fetch(`${getApiBaseUrl()}/auth/mode`);
      if (!res.ok) return { mode: 'local' as const };
      const body = (await res.json()) as { mode?: string };
      const m = String(body.mode || 'local').toLowerCase();
      return { mode: (m === 'oidc' ? 'oidc' : m === 'bypass' ? 'bypass' : 'local') as
        | 'local'
        | 'oidc'
        | 'bypass' };
    },
  });
  const localAuth = authMode.data?.mode === 'local';

  const principals = useQuery({
    queryKey: ['acl-principals', tenantId],
    enabled: !!tenantId,
    queryFn: async () => {
      const r = await api.get<{ principals?: Principal[] }>('/v1/principals');
      if (r.status >= 400) throw new Error(formatApiError(r));
      return r.body.principals || [];
    },
  });

  const groups = useQuery({
    queryKey: ['acl-groups', tenantId],
    enabled: !!tenantId,
    queryFn: async () => {
      const r = await api.get<{ groups?: Group[] }>('/v1/groups');
      if (r.status >= 400) throw new Error(formatApiError(r));
      return r.body.groups || [];
    },
  });

  const members = useQuery({
    queryKey: ['acl-members', tenantId, selectedGroupId],
    enabled: !!tenantId && !!selectedGroupId,
    queryFn: async () => {
      const r = await api.get<{ members?: Array<{ principal_id?: string }> }>(
        `/v1/groups/${encodeURIComponent(selectedGroupId!)}/members`,
      );
      if (r.status >= 400) throw new Error(formatApiError(r));
      return r.body.members || [];
    },
  });

  const sources = useQuery({
    queryKey: ['acl-sources', tenantId],
    enabled: !!tenantId && tab === 'grants',
    queryFn: async () => {
      const r = await api.get<{ sources?: SourceRow[] }>('/v1/sources');
      if (r.status >= 400) throw new Error(formatApiError(r));
      return (r.body.sources || []).filter((s) => s.status === 'active');
    },
  });

  const sourceAcl = useQuery({
    queryKey: ['acl-source', tenantId, selectedSourceId],
    enabled: !!tenantId && !!selectedSourceId,
    queryFn: async () => {
      const r = await api.get<{ acl?: AgentAcl & McpAcl }>(
        `/v1/sources/${encodeURIComponent(selectedSourceId!)}/acl`,
      );
      if (r.status >= 400) throw new Error(formatApiError(r));
      return r.body.acl;
    },
  });

  const selectedSource = useMemo(
    () => sources.data?.find((s) => s.id === selectedSourceId) || null,
    [sources.data, selectedSourceId],
  );

  useEffect(() => {
    const acl = sourceAcl.data;
    if (!acl || acl.kind !== 'agent') return;
    if (
      acl.visibility === 'public' ||
      acl.visibility === 'tenant' ||
      acl.visibility === 'group' ||
      acl.visibility === 'private' ||
      acl.visibility === 'global'
    ) {
      setAgentVis(
        acl.visibility === 'public' ? 'tenant' : (acl.visibility as AgentVis),
      );
    }
    setAgentOwner(acl.owner_principal || '');
    setAgentGroupId(acl.group_id || '');
  }, [sourceAcl.data]);

  const upsertUser = useMutation({
    mutationFn: async () => {
      const pid = principalId.trim();
      if (!pid) throw new Error('principal_id_required');
      const r = await api.post('/v1/principals', {
        principal_id: pid,
        display_name: displayName.trim() || pid,
        email: email.trim() || null,
      });
      if (r.status >= 400) throw new Error(formatApiError(r));
      return r.body;
    },
    onSuccess: () => {
      pushToast('Principal saved', 'success');
      setPrincipalId('');
      setDisplayName('');
      setEmail('');
      qc.invalidateQueries({ queryKey: ['acl-principals', tenantId] });
    },
    onError: (e) => pushToast(formatApiError(e), 'error'),
  });

  const createGroupMut = useMutation({
    mutationFn: async () => {
      const name = groupName.trim();
      if (!name) throw new Error('name_required');
      const r = await api.post('/v1/groups', { name });
      if (r.status >= 400) throw new Error(formatApiError(r));
      return r.body as { group?: Group };
    },
    onSuccess: (body) => {
      pushToast('Group created', 'success');
      setGroupName('');
      if (body.group?.id) setSelectedGroupId(body.group.id);
      qc.invalidateQueries({ queryKey: ['acl-groups', tenantId] });
    },
    onError: (e) => pushToast(formatApiError(e), 'error'),
  });

  const deleteGroupMut = useMutation({
    mutationFn: async (id: string) => {
      const r = await api.delete(`/v1/groups/${encodeURIComponent(id)}`);
      if (r.status >= 400) throw new Error(formatApiError(r));
    },
    onSuccess: () => {
      pushToast('Group deleted', 'success');
      setSelectedGroupId(null);
      qc.invalidateQueries({ queryKey: ['acl-groups', tenantId] });
    },
    onError: (e) => pushToast(formatApiError(e), 'error'),
  });

  const putMember = useMutation({
    mutationFn: async () => {
      if (!selectedGroupId) throw new Error('group_required');
      const pid = memberId.trim();
      if (!pid) throw new Error('principal_id_required');
      const r = await api.put(
        `/v1/groups/${encodeURIComponent(selectedGroupId)}/members/${encodeURIComponent(pid)}`,
      );
      if (r.status >= 400) throw new Error(formatApiError(r));
    },
    onSuccess: () => {
      pushToast('Member added', 'success');
      setMemberId('');
      qc.invalidateQueries({
        queryKey: ['acl-members', tenantId, selectedGroupId],
      });
      qc.invalidateQueries({ queryKey: ['acl-principals', tenantId] });
    },
    onError: (e) => pushToast(formatApiError(e), 'error'),
  });

  const removeMember = useMutation({
    mutationFn: async (pid: string) => {
      const r = await api.delete(
        `/v1/groups/${encodeURIComponent(selectedGroupId!)}/members/${encodeURIComponent(pid)}`,
      );
      if (r.status >= 400) throw new Error(formatApiError(r));
    },
    onSuccess: () => {
      pushToast('Member removed', 'success');
      qc.invalidateQueries({
        queryKey: ['acl-members', tenantId, selectedGroupId],
      });
    },
    onError: (e) => pushToast(formatApiError(e), 'error'),
  });

  const putAgentAcl = useMutation({
    mutationFn: async () => {
      if (!selectedSourceId) throw new Error('source_required');
      const r = await api.put(
        `/v1/sources/${encodeURIComponent(selectedSourceId)}/acl`,
        {
          visibility: agentVis,
          owner_principal: agentOwner.trim() || null,
          group_id: agentVis === 'group' ? agentGroupId.trim() || null : null,
        },
      );
      if (r.status >= 400) throw new Error(formatApiError(r));
    },
    onSuccess: () => {
      pushToast('Agent ACL saved', 'success');
      qc.invalidateQueries({
        queryKey: ['acl-source', tenantId, selectedSourceId],
      });
    },
    onError: (e) => pushToast(formatApiError(e), 'error'),
  });

  const putMcpGrant = useMutation({
    mutationFn: async () => {
      if (!selectedSourceId) throw new Error('source_required');
      const existing = sourceAcl.data?.grants || [];
      const next: Array<{
        principal_id?: string;
        group_id?: string;
        visibility?: string;
      }> = existing.map((g) => ({
        principal_id: g.principal_id || undefined,
        group_id: g.group_id || undefined,
        visibility: g.visibility || undefined,
      }));
      if (mcpTarget === 'tenant' || mcpTarget === 'global') {
        if (mcpTarget === 'global' && !isPlatformTenant) {
          throw new Error('global_platform_only');
        }
        next.push({ visibility: mcpTarget });
      } else {
        const v = mcpValue.trim();
        if (!v) throw new Error('grant_target_required');
        if (mcpTarget === 'principal') next.push({ principal_id: v });
        else next.push({ group_id: v });
      }
      const r = await api.put(
        `/v1/sources/${encodeURIComponent(selectedSourceId)}/acl`,
        { grants: next },
      );
      if (r.status >= 400) throw new Error(formatApiError(r));
    },
    onSuccess: () => {
      pushToast('MCP grant saved', 'success');
      setMcpValue('');
      qc.invalidateQueries({
        queryKey: ['acl-source', tenantId, selectedSourceId],
      });
    },
    onError: (e) => pushToast(formatApiError(e), 'error'),
  });

  const deleteMcpGrant = useMutation({
    mutationFn: async (aclId: string) => {
      const r = await api.delete(
        `/v1/sources/${encodeURIComponent(selectedSourceId!)}/acl/${encodeURIComponent(aclId)}`,
      );
      if (r.status >= 400) throw new Error(formatApiError(r));
    },
    onSuccess: () => {
      pushToast('Grant removed', 'success');
      qc.invalidateQueries({
        queryKey: ['acl-source', tenantId, selectedSourceId],
      });
    },
    onError: (e) => pushToast(formatApiError(e), 'error'),
  });

  const setPasswordMut = useMutation({
    mutationFn: async () => {
      const pid = principalId.trim();
      const username = (authUsername.trim() || pid).trim();
      const password = authPassword;
      if (!tenantId) throw new Error('tenant_required');
      if (!pid) throw new Error('principal_id_required');
      if (!username) throw new Error('username_required');
      if (!password) throw new Error('password_required');
      const res = await fetch(`${getApiBaseUrl()}/auth/users`, {
        method: 'PUT',
        headers: buildAuthHeaders({ bearer, tenantId }),
        body: JSON.stringify({
          tenant_id: tenantId,
          username,
          principal_id: pid,
          password,
        }),
      });
      if (res.status >= 400) {
        const body = (await res.json().catch(() => ({}))) as { error?: string };
        throw new Error(body.error || `auth_users_${res.status}`);
      }
      const body = (await res.json()) as Record<string, unknown>;
      if (
        typeof body.password === 'string' ||
        typeof body.password_hash === 'string'
      ) {
        throw new Error('password_leaked');
      }
    },
    onSuccess: () => {
      pushToast('Password set (local auth)', 'success');
      setAuthPassword('');
    },
    onError: (e) => pushToast(formatApiError(e), 'error'),
  });

  if (!tenantId) {
    return <p className="text-sm text-neutral-600">Select a tenant first.</p>;
  }

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap gap-2">
        {(
          [
            ['users', 'Users'],
            ['groups', 'Groups'],
            ['grants', 'Grants'],
          ] as const
        ).map(([id, label]) => (
          <Button
            key={id}
            type="button"
            size="sm"
            variant={tab === id ? 'default' : 'outline'}
            onClick={() => setTab(id)}
          >
            {label}
          </Button>
        ))}
      </div>

      {tab === 'users' ? (
        <Card>
          <CardHeader>
            <CardTitle>Principals</CardTitle>
          </CardHeader>
          <CardContent className="space-y-3">
            <div className="grid gap-3 md:grid-cols-3">
              <div>
                <Label htmlFor="acl-pid">principal_id</Label>
                <Input
                  id="acl-pid"
                  value={principalId}
                  onChange={(e) => setPrincipalId(e.target.value)}
                  placeholder="user-1"
                />
              </div>
              <div>
                <Label htmlFor="acl-dn">display_name</Label>
                <Input
                  id="acl-dn"
                  value={displayName}
                  onChange={(e) => setDisplayName(e.target.value)}
                />
              </div>
              <div>
                <Label htmlFor="acl-email">email</Label>
                <Input
                  id="acl-email"
                  value={email}
                  onChange={(e) => setEmail(e.target.value)}
                />
              </div>
            </div>
            <Button
              type="button"
              disabled={upsertUser.isPending}
              onClick={() => upsertUser.mutate()}
            >
              Upsert user
            </Button>
            {localAuth ? (
              <div className="space-y-3 rounded border border-dashed p-3">
                <p className="text-sm text-neutral-600">
                  Set password (local AuthN) — creates or resets{' '}
                  <code className="text-xs">local_auth_credentials</code>.
                  Username defaults to principal_id.
                </p>
                <div className="grid gap-3 md:grid-cols-2">
                  <div>
                    <Label htmlFor="acl-auth-user">username</Label>
                    <Input
                      id="acl-auth-user"
                      value={authUsername}
                      onChange={(e) => setAuthUsername(e.target.value)}
                      placeholder={principalId || 'same as principal_id'}
                    />
                  </div>
                  <div>
                    <Label htmlFor="acl-auth-pass">password</Label>
                    <Input
                      id="acl-auth-pass"
                      type="password"
                      autoComplete="new-password"
                      value={authPassword}
                      onChange={(e) => setAuthPassword(e.target.value)}
                    />
                  </div>
                </div>
                <Button
                  type="button"
                  variant="outline"
                  disabled={setPasswordMut.isPending || !principalId.trim()}
                  onClick={() => setPasswordMut.mutate()}
                >
                  Set password
                </Button>
              </div>
            ) : null}
            {principals.isError ? (
              <p className="text-sm text-red-600">
                {formatApiError(principals.error)}
              </p>
            ) : null}
            <ul className="divide-y rounded border text-sm">
              {(principals.data || []).map((p) => (
                <li
                  key={p.principal_id}
                  className="flex items-center justify-between gap-2 px-3 py-2"
                >
                  <button
                    type="button"
                    className="min-w-0 flex-1 text-left hover:underline"
                    onClick={() => {
                      setPrincipalId(p.principal_id || '');
                      setDisplayName(p.display_name || '');
                      setEmail(p.email || '');
                      setAuthUsername(p.principal_id || '');
                    }}
                  >
                    <span className="font-medium">{p.display_name || p.principal_id}</span>
                    <span className="ml-2 text-neutral-500">{p.principal_id}</span>
                    {p.email ? (
                      <span className="ml-2 text-neutral-400">{p.email}</span>
                    ) : null}
                  </button>
                </li>
              ))}
              {!principals.isLoading && (principals.data || []).length === 0 ? (
                <li className="px-3 py-2 text-neutral-500">No principals yet.</li>
              ) : null}
            </ul>
          </CardContent>
        </Card>
      ) : null}

      {tab === 'groups' ? (
        <div className="grid gap-4 md:grid-cols-2">
          <Card>
            <CardHeader>
              <CardTitle>Groups</CardTitle>
            </CardHeader>
            <CardContent className="space-y-3">
              <div className="flex gap-2">
                <Input
                  value={groupName}
                  onChange={(e) => setGroupName(e.target.value)}
                  placeholder="group name"
                />
                <Button
                  type="button"
                  disabled={createGroupMut.isPending}
                  onClick={() => createGroupMut.mutate()}
                >
                  Create
                </Button>
              </div>
              <ul className="divide-y rounded border text-sm">
                {(groups.data || []).map((g) => (
                  <li
                    key={g.id}
                    className={`flex items-center justify-between gap-2 px-3 py-2 ${
                      selectedGroupId === g.id ? 'bg-neutral-100' : ''
                    }`}
                  >
                    <button
                      type="button"
                      className="text-left font-medium"
                      onClick={() => setSelectedGroupId(g.id || null)}
                    >
                      {g.name}
                    </button>
                    <Button
                      type="button"
                      size="sm"
                      variant="outline"
                      onClick={() => g.id && deleteGroupMut.mutate(g.id)}
                    >
                      Delete
                    </Button>
                  </li>
                ))}
              </ul>
            </CardContent>
          </Card>
          <Card>
            <CardHeader>
              <CardTitle>Members</CardTitle>
            </CardHeader>
            <CardContent className="space-y-3">
              {!selectedGroupId ? (
                <p className="text-sm text-neutral-600">Select a group.</p>
              ) : (
                <>
                  <div className="flex gap-2">
                    <Input
                      value={memberId}
                      onChange={(e) => setMemberId(e.target.value)}
                      placeholder="principal_id"
                    />
                    <Button
                      type="button"
                      disabled={putMember.isPending}
                      onClick={() => putMember.mutate()}
                    >
                      Add
                    </Button>
                  </div>
                  <ul className="divide-y rounded border text-sm">
                    {(members.data || []).map((m) => (
                      <li
                        key={m.principal_id}
                        className="flex items-center justify-between px-3 py-2"
                      >
                        <span>{m.principal_id}</span>
                        <Button
                          type="button"
                          size="sm"
                          variant="outline"
                          onClick={() =>
                            m.principal_id && removeMember.mutate(m.principal_id)
                          }
                        >
                          Remove
                        </Button>
                      </li>
                    ))}
                  </ul>
                </>
              )}
            </CardContent>
          </Card>
        </div>
      ) : null}

      {tab === 'grants' ? (
        <div className="grid gap-4 md:grid-cols-2">
          <Card>
            <CardHeader>
              <CardTitle>Sources</CardTitle>
            </CardHeader>
            <CardContent>
              <ul className="max-h-80 divide-y overflow-y-auto rounded border text-sm">
                {(sources.data || []).map((s) => (
                  <li key={s.id}>
                    <button
                      type="button"
                      className={`flex w-full flex-col px-3 py-2 text-left ${
                        selectedSourceId === s.id ? 'bg-neutral-100' : ''
                      }`}
                      onClick={() => setSelectedSourceId(s.id || null)}
                    >
                      <span className="font-medium">
                        {s.kind}/{s.name}@{s.version}
                      </span>
                      <span className="text-xs text-neutral-500">{s.id}</span>
                    </button>
                  </li>
                ))}
              </ul>
            </CardContent>
          </Card>
          <Card>
            <CardHeader>
              <CardTitle>ACL</CardTitle>
            </CardHeader>
            <CardContent className="space-y-3">
              {!selectedSource ? (
                <p className="text-sm text-neutral-600">Select a source.</p>
              ) : selectedSource.kind === 'agent' ? (
                <>
                  <p className="text-sm text-neutral-600">
                    Agent visibility · owner · group
                  </p>
                  <div className="grid gap-2">
                    <Label htmlFor="acl-vis">visibility</Label>
                    <select
                      id="acl-vis"
                      className="h-9 rounded border px-2 text-sm"
                      value={agentVis}
                      onChange={(e) =>
                        setAgentVis(e.target.value as AgentVis)
                      }
                    >
                      <option value="private">private (나만)</option>
                      <option value="group">group (내 그룹)</option>
                      <option value="tenant">tenant (테넌트 전체)</option>
                      <option value="global" disabled={!isPlatformTenant}>
                        global (플랫폼 전역)
                      </option>
                    </select>
                    {!isPlatformTenant && agentVis === 'global' ? (
                      <p className="text-xs text-amber-700">
                        global은 platform 테넌트에서만 저장됩니다.
                      </p>
                    ) : null}
                    <Label htmlFor="acl-owner">owner_principal</Label>
                    <Input
                      id="acl-owner"
                      value={agentOwner}
                      onChange={(e) => setAgentOwner(e.target.value)}
                    />
                    {agentVis === 'group' ? (
                      <>
                        <Label htmlFor="acl-gid">group_id</Label>
                        <select
                          id="acl-gid"
                          className="h-9 rounded border px-2 text-sm"
                          value={agentGroupId}
                          onChange={(e) => setAgentGroupId(e.target.value)}
                        >
                          <option value="">Select group</option>
                          {(groups.data || []).map((g) => (
                            <option key={g.id} value={g.id}>
                              {g.name}
                            </option>
                          ))}
                        </select>
                      </>
                    ) : null}
                    <Button
                      type="button"
                      disabled={putAgentAcl.isPending}
                      onClick={() => putAgentAcl.mutate()}
                    >
                      Save agent ACL
                    </Button>
                    {sourceAcl.data?.visibility ? (
                      <p className="text-xs text-neutral-500">
                        current: {sourceAcl.data.visibility}
                        {sourceAcl.data.owner_principal
                          ? ` · owner=${sourceAcl.data.owner_principal}`
                          : ''}
                      </p>
                    ) : null}
                  </div>
                </>
              ) : (
                <>
                  <p className="text-sm text-neutral-600">
                    MCP grants (principal · group · tenant · global)
                  </p>
                  <div className="flex flex-wrap gap-2">
                    <select
                      className="h-9 rounded border px-2 text-sm"
                      value={mcpTarget}
                      onChange={(e) =>
                        setMcpTarget(e.target.value as McpTarget)
                      }
                    >
                      <option value="principal">principal</option>
                      <option value="group">group</option>
                      <option value="tenant">tenant (전체)</option>
                      <option value="global" disabled={!isPlatformTenant}>
                        global (플랫폼)
                      </option>
                    </select>
                    {mcpTarget === 'group' ? (
                      <select
                        className="h-9 min-w-[10rem] flex-1 rounded border px-2 text-sm"
                        value={mcpValue}
                        onChange={(e) => setMcpValue(e.target.value)}
                      >
                        <option value="">Select group</option>
                        {(groups.data || []).map((g) => (
                          <option key={g.id} value={g.id}>
                            {g.name}
                          </option>
                        ))}
                      </select>
                    ) : mcpTarget === 'principal' ? (
                      <Input
                        className="min-w-[10rem] flex-1"
                        value={mcpValue}
                        onChange={(e) => setMcpValue(e.target.value)}
                        placeholder="principal_id"
                      />
                    ) : null}
                    <Button
                      type="button"
                      disabled={putMcpGrant.isPending}
                      onClick={() => putMcpGrant.mutate()}
                    >
                      Add grant
                    </Button>
                  </div>
                  <ul className="divide-y rounded border text-sm">
                    {(sourceAcl.data?.grants || []).map((g) => (
                      <li
                        key={g.id}
                        className="flex items-center justify-between px-3 py-2"
                      >
                        <span>
                          {g.principal_id
                            ? `user:${g.principal_id}`
                            : g.group_id
                              ? `group:${g.group_id}`
                              : `scope:${g.visibility || 'tenant'}`}
                        </span>
                        <Button
                          type="button"
                          size="sm"
                          variant="outline"
                          onClick={() => g.id && deleteMcpGrant.mutate(g.id)}
                        >
                          Remove
                        </Button>
                      </li>
                    ))}
                    {(sourceAcl.data?.grants || []).length === 0 ? (
                      <li className="px-3 py-2 text-neutral-500">No grants.</li>
                    ) : null}
                  </ul>
                </>
              )}
            </CardContent>
          </Card>
        </div>
      ) : null}
    </div>
  );
}
