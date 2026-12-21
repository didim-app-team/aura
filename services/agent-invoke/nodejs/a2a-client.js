'use strict';

/**
 * A2A v1.0 JSON-RPC client — third-party agents behind entrypoint=aura:a2a (agent-a2a.md).
 * HTTP only inside agent_invoke; injectable fetch (ctx.a2aFetch).
 */

const A2A_ENTRYPOINT = 'aura:a2a';
const DEFAULT_PROTOCOL_VERSION = '1.0';
const DONE_STATES = new Set([
  'TASK_STATE_COMPLETED',
  'TASK_STATE_INPUT_REQUIRED',
  'TASK_STATE_AUTH_REQUIRED',
]);
const FAIL_STATES = {
  TASK_STATE_FAILED: 'a2a_task_failed',
  TASK_STATE_REJECTED: 'a2a_task_rejected',
  TASK_STATE_CANCELED: 'cancelled',
};

function isA2aEntrypoint(entrypoint) {
  return entrypoint === A2A_ENTRYPOINT;
}

function fail(message, status, extra) {
  const err = new Error(message);
  err.status = status;
  if (message === 'cancelled') err.code = 'cancelled';
  return Object.assign(err, extra || {});
}

function newId(prefix) {
  return `${prefix}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 9)}`;
}

function rpcHeaders(protocolVersion, streaming) {
  return {
    'Content-Type': 'application/json',
    Accept: streaming ? 'text/event-stream' : 'application/json',
    'A2A-Version': protocolVersion || DEFAULT_PROTOCOL_VERSION,
  };
}

/** @param {{ text: string, streaming?: boolean, protocolVersion?: string }} opts */
function buildA2aRequest(opts) {
  const o = opts || {};
  const streaming = o.streaming !== false;
  const id = newId('a2a');
  return {
    id,
    headers: rpcHeaders(o.protocolVersion, streaming),
    body: {
      jsonrpc: '2.0',
      id,
      method: streaming ? 'SendStreamingMessage' : 'SendMessage',
      params: {
        message: {
          messageId: newId('msg'),
          role: 'ROLE_USER',
          parts: [{ text: String(o.text || '') }],
        },
      },
    },
  };
}

function partsText(parts) {
  if (!Array.isArray(parts)) return '';
  return parts
    .filter((p) => p && typeof p.text === 'string')
    .map((p) => p.text)
    .join('');
}

function contentType(res) {
  const h = res && res.headers;
  if (!h) return '';
  return String((typeof h.get === 'function' ? h.get('content-type') : h['content-type']) || '');
}

/** JSON-RPC messages from a JSON body or an SSE stream (one `data:` line per message). */
async function* rpcMessages(res) {
  if (!contentType(res).toLowerCase().includes('text/event-stream')) {
    const text = await res.text();
    yield JSON.parse(text);
    return;
  }
  const decoder = new TextDecoder();
  let buf = '';
  const body = res.body;
  const chunks =
    body && typeof body[Symbol.asyncIterator] === 'function'
      ? body
      : [Buffer.from(await res.text(), 'utf8')];
  for await (const chunk of chunks) {
    buf += typeof chunk === 'string' ? chunk : decoder.decode(chunk, { stream: true });
    let nl;
    while ((nl = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, nl).trim();
      buf = buf.slice(nl + 1);
      if (line.startsWith('data:')) yield JSON.parse(line.slice(5).trim());
    }
  }
  const last = buf.trim();
  if (last.startsWith('data:')) yield JSON.parse(last.slice(5).trim());
}

async function postRpc(fetchFn, endpoint, headers, body, signal) {
  const res = await fetchFn(endpoint, {
    method: 'POST',
    headers,
    body: JSON.stringify(body),
    signal,
  });
  if (!res || !res.ok) throw fail(`a2a_http_${res ? res.status : 0}`, 502);
  return res;
}

async function cancelTask(fetchFn, endpoint, protocolVersion, taskId) {
  if (!taskId) return;
  try {
    const res = await postRpc(fetchFn, endpoint, rpcHeaders(protocolVersion, false), {
      jsonrpc: '2.0',
      id: newId('a2a'),
      method: 'CancelTask',
      params: { id: taskId },
    });
    await res.text();
  } catch (_) {
    /* best-effort */
  }
}

/**
 * runTurn for entrypoint=aura:a2a (root or sub-agent).
 * @returns {{ text: string, mode: 'a2a', a2a: { task_id, context_id, state } }}
 */
async function a2aRunTurn(ctx) {
  const cfg = (ctx && ctx.cfg) || {};
  const endpoint = cfg.a2a_endpoint;
  if (typeof endpoint !== 'string' || !endpoint) throw fail('a2a_endpoint_required', 500);
  if (!/^https?:\/\//i.test(endpoint)) throw fail('a2a_endpoint_invalid', 500);
  const fetchFn = ctx.a2aFetch || globalThis.fetch;
  if (typeof fetchFn !== 'function') throw fail('fetch_required', 500);

  const streaming = cfg.a2a_streaming !== false;
  const protocolVersion = cfg.a2a_protocol_version;
  const stream = ctx.stream !== false;
  const publish = async (text) => {
    if (!stream || !ctx.publishStream || !text) return;
    await ctx.publishStream(ctx.run_id, { type: 'token', text, agent: ctx.agent || undefined });
  };
  const inputText = (ctx.input && typeof ctx.input.text === 'string' && ctx.input.text) || '';
  const req = buildA2aRequest({ text: inputText, streaming, protocolVersion });
  const abort = new AbortController();
  const res = await postRpc(fetchFn, endpoint, req.headers, req.body, abort.signal);

  const st = { task_id: null, context_id: null, state: null };
  let artifactText = '';
  let messageText = '';
  let statusText = '';
  let published = false;
  const track = (obj) => {
    if (obj.taskId || obj.id) st.task_id = obj.taskId || obj.id;
    if (obj.contextId) st.context_id = obj.contextId;
    if (obj.status && obj.status.state) st.state = obj.status.state;
    const s = obj.status && obj.status.message && partsText(obj.status.message.parts);
    if (s) statusText = s;
  };

  for await (const msg of rpcMessages(res)) {
    if (msg && msg.error) {
      throw fail('a2a_rpc_error', 502, { detail: String(msg.error.message || msg.error.code || '') });
    }
    const r = (msg && msg.result) || {};
    if (r.task) {
      track(r.task);
      for (const a of r.task.artifacts || []) {
        const t = partsText(a && a.parts);
        artifactText += t;
        if (t) {
          published = true;
          await publish(t);
        }
      }
    } else if (r.message && r.message.role !== 'ROLE_USER') {
      const t = partsText(r.message.parts);
      messageText += t;
      if (t) {
        published = true;
        await publish(t);
      }
    } else if (r.artifactUpdate) {
      track(r.artifactUpdate);
      const t = partsText(r.artifactUpdate.artifact && r.artifactUpdate.artifact.parts);
      artifactText += t;
      if (t) {
        published = true;
        await publish(t);
      }
    } else if (r.statusUpdate) {
      track(r.statusUpdate);
    }
    if (ctx.runControl && ctx.runControl.cancelled) {
      abort.abort();
      await cancelTask(fetchFn, endpoint, protocolVersion, st.task_id);
      throw fail('cancelled', 499);
    }
    if (FAIL_STATES[st.state]) {
      throw fail(FAIL_STATES[st.state], st.state === 'TASK_STATE_CANCELED' ? 499 : 502, {
        detail: statusText || undefined,
      });
    }
    if (DONE_STATES.has(st.state)) break;
  }
  abort.abort();

  const text = artifactText || messageText || statusText;
  if (text && !published) await publish(text);
  return { text, mode: 'a2a', a2a: st };
}

module.exports = {
  A2A_ENTRYPOINT,
  isA2aEntrypoint,
  buildA2aRequest,
  a2aRunTurn,
};
