/** A2A Agent Card helpers — Admin UI discovery (agent-a2a.md). */

export function wellKnownCardUrl(baseOrCard: string): string {
  const raw = (baseOrCard || '').trim();
  if (!raw) return '';
  try {
    const u = new URL(raw);
    if (u.pathname.endsWith('agent-card.json')) return u.toString();
    return new URL('/.well-known/agent-card.json', u.origin).toString();
  } catch {
    return '';
  }
}

export function jsonRpcUrlFromCard(card: unknown): string | null {
  if (!card || typeof card !== 'object') return null;
  const c = card as {
    supportedInterfaces?: { url?: string; protocolBinding?: string }[];
    url?: string;
  };
  const list = Array.isArray(c.supportedInterfaces) ? c.supportedInterfaces : [];
  for (const iface of list) {
    if (
      iface &&
      String(iface.protocolBinding || '').toUpperCase() === 'JSONRPC' &&
      typeof iface.url === 'string' &&
      iface.url.trim()
    ) {
      return iface.url.trim();
    }
  }
  return typeof c.url === 'string' && c.url.trim() ? c.url.trim() : null;
}

export async function discoverA2aEndpoint(
  cardOrBase: string,
  fetchImpl: typeof fetch = fetch
): Promise<{ endpoint: string | null; error: string | null }> {
  const url = wellKnownCardUrl(cardOrBase);
  if (!url) return { endpoint: null, error: 'a2a_card_url_invalid' };
  try {
    const res = await fetchImpl(url, { method: 'GET', headers: { Accept: 'application/json' } });
    if (!res.ok) return { endpoint: null, error: `a2a_card_http_${res.status}` };
    const card = await res.json();
    const endpoint = jsonRpcUrlFromCard(card);
    if (!endpoint) return { endpoint: null, error: 'a2a_card_jsonrpc_missing' };
    return { endpoint, error: null };
  } catch (err) {
    return { endpoint: null, error: String(err) };
  }
}
