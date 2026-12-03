'use strict';

/**
 * Lab Streamable HTTP MCP bridge → HydraDB graph-node HTTPS OpenCypher API.
 * Image ships no hydradb-mcp binary; this adapter exposes graph_query for Aura mcp_invoke.
 */
const http = require('http');

const PORT = Number(process.env.PORT || 8080);
const GRAPH_HTTP_URL = (
  process.env.GRAPH_HTTP_URL ||
  'http://hydradb-https.hydradb.svc.cluster.local:8443'
).replace(/\/$/, '');
const GRAPH_NAMESPACE = process.env.GRAPH_NAMESPACE || 'aura-lab';
const GRAPH_CELL_ID = process.env.GRAPH_CELL_ID || 'cell-0';
const GRAPH_ID = process.env.GRAPH_ID || 'default';
const GRAPH_AUTH_TOKEN = process.env.GRAPH_AUTH_TOKEN || '';

const TOOLS = [
  {
    name: 'graph_query',
    description:
      'Run one OpenCypher statement against self-hosted HydraDB (Aura lab RustFS).',
    inputSchema: {
      type: 'object',
      properties: {
        query: { type: 'string', description: 'OpenCypher statement' },
        cell_id: { type: 'string' },
      },
      required: ['query'],
    },
  },
];

function send(res, status, body) {
  const data = JSON.stringify(body);
  res.writeHead(status, {
    'Content-Type': 'application/json',
    'Content-Length': Buffer.byteLength(data),
  });
  res.end(data);
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

async function runCypher(query, cellId) {
  const url = `${GRAPH_HTTP_URL}/v1/graphs/${encodeURIComponent(GRAPH_ID)}/query`;
  const headers = {
    'Content-Type': 'application/json',
    'X-Graph-Namespace': GRAPH_NAMESPACE,
  };
  if (GRAPH_AUTH_TOKEN) {
    headers.Authorization = `Bearer ${GRAPH_AUTH_TOKEN}`;
  }
  const res = await fetch(url, {
    method: 'POST',
    headers,
    body: JSON.stringify({
      cell_id: cellId || GRAPH_CELL_ID,
      query,
    }),
  });
  const text = await res.text();
  let json;
  try {
    json = JSON.parse(text);
  } catch {
    throw new Error(`hydradb_non_json:${res.status}:${text.slice(0, 200)}`);
  }
  if (!res.ok) {
    throw new Error(`hydradb_http_${res.status}:${text.slice(0, 400)}`);
  }
  return json;
}

async function handleJsonRpc(msg) {
  if (!msg || msg.jsonrpc !== '2.0') {
    return {
      jsonrpc: '2.0',
      id: msg && msg.id != null ? msg.id : null,
      error: { code: -32600, message: 'invalid_request' },
    };
  }
  const id = msg.id;
  if (msg.method === 'tools/list') {
    return { jsonrpc: '2.0', id, result: { tools: TOOLS } };
  }
  if (msg.method === 'tools/call') {
    const name = msg.params && msg.params.name;
    const args = (msg.params && msg.params.arguments) || {};
    if (name !== 'graph_query') {
      return {
        jsonrpc: '2.0',
        id,
        error: { code: -32601, message: `unknown_tool:${name}` },
      };
    }
    const query = args.query;
    if (!query || typeof query !== 'string') {
      return {
        jsonrpc: '2.0',
        id,
        error: { code: -32602, message: 'query_required' },
      };
    }
    try {
      const out = await runCypher(query, args.cell_id);
      return {
        jsonrpc: '2.0',
        id,
        result: {
          content: [{ type: 'text', text: JSON.stringify(out) }],
          structuredContent: out,
        },
      };
    } catch (err) {
      return {
        jsonrpc: '2.0',
        id,
        error: { code: -32000, message: String((err && err.message) || err) },
      };
    }
  }
  if (msg.method === 'initialize') {
    return {
      jsonrpc: '2.0',
      id,
      result: {
        protocolVersion: '2025-06-18',
        capabilities: { tools: {} },
        serverInfo: { name: 'aura-hydradb-mcp-bridge', version: '0.1.0' },
      },
    };
  }
  return {
    jsonrpc: '2.0',
    id,
    error: { code: -32601, message: `method_not_found:${msg.method}` },
  };
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url || '/', 'http://localhost');
  if (req.method === 'GET' && (url.pathname === '/health' || url.pathname === '/healthz')) {
    send(res, 200, { ok: true });
    return;
  }
  if (req.method !== 'POST') {
    send(res, 405, { error: 'method_not_allowed' });
    return;
  }
  if (url.pathname !== '/' && url.pathname !== '/mcp') {
    send(res, 404, { error: 'not_found' });
    return;
  }
  let raw;
  try {
    raw = await readBody(req);
  } catch (err) {
    send(res, 400, { error: String(err) });
    return;
  }
  let msg;
  try {
    msg = JSON.parse(raw || '{}');
  } catch {
    send(res, 400, {
      jsonrpc: '2.0',
      id: null,
      error: { code: -32700, message: 'parse_error' },
    });
    return;
  }
  const out = await handleJsonRpc(msg);
  send(res, 200, out);
});

server.listen(PORT, '0.0.0.0', () => {
  process.stdout.write(`hydradb-mcp-bridge listening on ${PORT}\n`);
});
