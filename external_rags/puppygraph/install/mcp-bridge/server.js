'use strict';

/**
 * Lab Streamable HTTP MCP bridge → PuppyGraph POST /submitCypher.
 * Official @puppygraph/mcp-server is stdio-only; Aura mcp_invoke needs Streamable HTTP.
 */
const http = require('http');

const PORT = Number(process.env.PORT || 8080);
const PUPPYGRAPH_HTTP_URL = (
  process.env.PUPPYGRAPH_HTTP_URL ||
  'http://puppygraph.puppygraph.svc.cluster.local:8081'
).replace(/\/$/, '');
const PUPPYGRAPH_USERNAME = process.env.PUPPYGRAPH_USERNAME || 'puppygraph';
const PUPPYGRAPH_PASSWORD = process.env.PUPPYGRAPH_PASSWORD || '';
const READ_ONLY = String(process.env.PUPPYGRAPH_READ_ONLY || 'true').toLowerCase() !== 'false';

const WRITE_RE =
  /\b(CREATE|MERGE|DELETE|SET|REMOVE|DROP|LOAD\s+CSV|FOREACH)\b/i;

const TOOLS = [
  {
    name: 'puppygraph_query',
    description:
      'Run one openCypher statement against lab PuppyGraph (Developer 1-pod; on-demand GraphRAG; not aura.rpc.memory.recall).',
    inputSchema: {
      type: 'object',
      properties: {
        query: { type: 'string', description: 'openCypher statement' },
      },
      required: ['query'],
    },
  },
];

function isWriteCypher(query) {
  return WRITE_RE.test(String(query || ''));
}

function basicAuthHeader() {
  const token = Buffer.from(
    `${PUPPYGRAPH_USERNAME}:${PUPPYGRAPH_PASSWORD}`,
    'utf8',
  ).toString('base64');
  return `Basic ${token}`;
}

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

async function runCypher(query) {
  const url = `${PUPPYGRAPH_HTTP_URL}/submitCypher`;
  const res = await fetch(url, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: basicAuthHeader(),
    },
    body: JSON.stringify({ query }),
  });
  const text = await res.text();
  let json;
  try {
    json = JSON.parse(text);
  } catch {
    throw new Error(`puppygraph_non_json:${res.status}:${text.slice(0, 200)}`);
  }
  if (!res.ok) {
    throw new Error(`puppygraph_http_${res.status}:${text.slice(0, 400)}`);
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
    if (name !== 'puppygraph_query') {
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
    if (READ_ONLY && isWriteCypher(query)) {
      return {
        jsonrpc: '2.0',
        id,
        error: {
          code: -32602,
          message: 'read_only: write Cypher rejected (set PUPPYGRAPH_READ_ONLY=false to allow)',
        },
      };
    }
    try {
      const out = await runCypher(query);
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
        serverInfo: { name: 'aura-puppygraph-mcp-bridge', version: '0.1.0' },
      },
    };
  }
  return {
    jsonrpc: '2.0',
    id,
    error: { code: -32601, message: `method_not_found:${msg.method}` },
  };
}

function startServer() {
  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url || '/', 'http://localhost');
    if (
      req.method === 'GET' &&
      (url.pathname === '/health' || url.pathname === '/healthz')
    ) {
      send(res, 200, { ok: true, read_only: READ_ONLY });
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
    process.stdout.write(`puppygraph-mcp-bridge listening on ${PORT}\n`);
  });
  return server;
}

module.exports = {
  TOOLS,
  isWriteCypher,
  handleJsonRpc,
  startServer,
};

if (require.main === module) {
  startServer();
}
