export type AgentSource = {
  id: string;
  name: string;
  version: string;
  status: string;
  kind: string;
};

export type ListAgentsOpts = {
  tenantId: string;
  adminBearer?: string;
  sourcesBase?: string;
  fetchImpl?: typeof fetch;
};

/** Active agents only. Empty catalog / error → [] (no lab fake fallback). */
export async function listActiveAgents(opts: ListAgentsOpts): Promise<AgentSource[]> {
  const base = (opts.sourcesBase ?? '/v1').replace(/\/$/, '');
  const fetchImpl = opts.fetchImpl ?? fetch;
  try {
    const res = await fetchImpl(`${base}/sources`, {
      headers: {
        'x-aura-tenant-id': opts.tenantId,
        ...(opts.adminBearer
          ? { authorization: `Bearer ${opts.adminBearer}` }
          : {}),
      },
    });
    if (!res.ok) return [];
    const body = (await res.json()) as {
      sources?: Array<Record<string, unknown>>;
    };
    const rows = Array.isArray(body.sources) ? body.sources : [];
    return rows
      .filter(
        (r) =>
          r.kind === 'agent' &&
          r.status === 'active' &&
          typeof r.name === 'string' &&
          typeof r.version === 'string',
      )
      .map((r) => ({
        id: String(r.id ?? `${r.name}@${r.version}`),
        name: String(r.name),
        version: String(r.version),
        status: 'active',
        kind: 'agent',
      }));
  } catch {
    return [];
  }
}
