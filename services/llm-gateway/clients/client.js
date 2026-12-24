'use strict';

/**
 * Function-side LLM client — sole egress to cluster LLM Gateway (ARCHITECTURE §9.4).
 * Constructor / assertFunctionLlmEgress reject provider hosts (openai/anthropic/…).
 */

const GATEWAY_HOSTS = Object.freeze([
  'aura-llm-gateway',
  'aura-llm-gateway.aura',
  'aura-llm-gateway.aura.svc',
  'aura-llm-gateway.aura.svc.cluster.local',
  'localhost',
  '127.0.0.1',
]);

const PROVIDER_BLOCKLIST = Object.freeze([
  'api.openai.com',
  'api.anthropic.com',
  'generativelanguage.googleapis.com',
  'api.cohere.ai',
  'api.mistral.ai',
  'api.groq.com',
  'openrouter.ai',
]);

/**
 * @param {string} urlOrHost
 * @returns {string} hostname lowercased
 */
function extractHost(urlOrHost) {
  if (!urlOrHost || typeof urlOrHost !== 'string') {
    const err = new Error('url_required');
    err.code = 'url_required';
    throw err;
  }
  let host = urlOrHost.trim();
  if (host.includes('://')) {
    try {
      host = new URL(host).hostname;
    } catch {
      const err = new Error('url_invalid');
      err.code = 'url_invalid';
      throw err;
    }
  } else if (host.includes('/')) {
    host = host.split('/')[0];
  }
  if (host.includes(':') && !host.startsWith('[')) {
    host = host.split(':')[0];
  }
  return host.toLowerCase();
}

/**
 * @param {string} url
 */
function assertFunctionLlmEgress(url) {
  const host = extractHost(url);
  if (PROVIDER_BLOCKLIST.some((b) => host === b || host.endsWith(`.${b}`))) {
    const err = new Error(`provider_direct_forbidden:${host}`);
    err.code = 'provider_direct_forbidden';
    err.host = host;
    throw err;
  }
  const allowed = GATEWAY_HOSTS.some(
    (g) => host === g || host === g.toLowerCase(),
  );
  if (!allowed) {
    const err = new Error(`provider_direct_forbidden:${host}`);
    err.code = 'provider_direct_forbidden';
    err.host = host;
    throw err;
  }
}

/**
 * @param {{ baseUrl: string, transport?: Function }} opts
 */
/**
 * Read Gateway SSE (`stream: true`): `chat.completion.chunk` content → onDelta; the final
 * `chat.completion` (or `{error, status}`) is returned as the body.
 * @param {AsyncIterable<Uint8Array|string>|Iterable<Uint8Array|string>} chunks
 */
async function consumeChatSse(chunks, onDelta) {
  const decoder = new TextDecoder();
  let buf = '';
  let final = null;
  const handle = async (raw) => {
    const line = raw.replace(/\r$/, '');
    if (!line.startsWith('data:')) return;
    const data = line.slice(5).trim();
    if (!data || data === '[DONE]') return;
    let obj;
    try {
      obj = JSON.parse(data);
    } catch {
      return;
    }
    if (obj && obj.object === 'chat.completion.chunk') {
      const piece = obj.choices && obj.choices[0] && obj.choices[0].delta && obj.choices[0].delta.content;
      if (typeof piece === 'string' && piece) await onDelta(piece);
    } else if (obj && typeof obj === 'object') {
      final = obj;
    }
  };
  for await (const c of chunks) {
    buf += typeof c === 'string' ? c : decoder.decode(c, { stream: true });
    let i;
    while ((i = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, i);
      buf = buf.slice(i + 1);
      await handle(line);
    }
  }
  buf += decoder.decode();
  if (buf) await handle(buf);
  return final || {};
}

function createLlmGatewayClient(opts) {
  const o = opts && typeof opts === 'object' ? opts : {};
  if (!o.baseUrl || typeof o.baseUrl !== 'string') {
    const err = new Error('base_url_required');
    err.code = 'base_url_required';
    throw err;
  }
  assertFunctionLlmEgress(o.baseUrl);
  const base = o.baseUrl.replace(/\/$/, '');
  const transport = o.transport;

  return {
    /**
     * @param {{ tenant_id: string, model: string, messages: object[], stream?: boolean, route_pin?: string|null, onDelta?: (text: string) => unknown, traceparent?: string, session_id?: string, run_id?: string, capture_content?: boolean, signal?: AbortSignal }} req
     * `stream: true` + `onDelta`: content pieces go to onDelta as the Gateway streams them;
     * the resolved body is the final chat.completion either way.
     * `signal` drops the connection, and with it the Gateway's call to the provider.
     */
    async chatCompletions(req) {
      const r = req && typeof req === 'object' ? req : {};
      if (!r.tenant_id || typeof r.tenant_id !== 'string') {
        const err = new Error('tenant_id_required');
        err.code = 'tenant_id_required';
        throw err;
      }
      const body = {
        model: r.model,
        messages: r.messages,
      };
      if (r.stream != null) body.stream = r.stream;
      if (r.tools != null) body.tools = r.tools;
      if (r.tool_choice != null) body.tool_choice = r.tool_choice;
      if (r.max_tokens != null) body.max_tokens = r.max_tokens;
      if (r.temperature != null) body.temperature = r.temperature;
      const headers = {
        'content-type': 'application/json',
        'x-aura-tenant-id': r.tenant_id,
      };
      if (r.route_pin != null && r.route_pin !== '') {
        headers['x-aura-route-pin'] = String(r.route_pin);
      }
      // Trace context for the Gateway's LLM span — headers only (agent-observability-phoenix.md §2).
      for (const [key, name] of [
        ['traceparent', 'traceparent'],
        ['session_id', 'x-aura-session-id'],
        ['run_id', 'x-aura-run-id'],
      ]) {
        if (typeof r[key] === 'string' && r[key]) headers[name] = r[key];
      }
      if (r.capture_content === true) headers['x-aura-capture-content'] = 'true';
      const path = '/v1/chat/completions';
      const onDelta = r.stream && typeof r.onDelta === 'function' ? r.onDelta : null;
      if (typeof transport === 'function') {
        return transport({
          method: 'POST',
          url: `${base}${path}`,
          path,
          headers,
          body,
          ...(onDelta ? { onDelta } : {}),
          ...(r.signal ? { signal: r.signal } : {}),
        });
      }
      // Async HTTP — parity with client.py httpx.AsyncClient (never block the event loop).
      const res = await fetch(`${base}${path}`, {
        method: 'POST',
        headers,
        body: JSON.stringify(body),
        ...(r.signal ? { signal: r.signal } : {}),
      });
      const ctype = (res.headers && res.headers.get && res.headers.get('content-type')) || '';
      if (onDelta && res.body && ctype.includes('event-stream')) {
        const final = await consumeChatSse(res.body, onDelta);
        const status = typeof final.status === 'number' ? final.status : res.status;
        return { status, body: final };
      }
      const json = await res.json().catch(() => ({}));
      return { status: res.status, body: json };
    },
  };
}

module.exports = {
  GATEWAY_HOSTS,
  PROVIDER_BLOCKLIST,
  extractHost,
  assertFunctionLlmEgress,
  createLlmGatewayClient,
  consumeChatSse,
};
