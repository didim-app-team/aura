'use strict';

/**
 * Thin HydraDB OpenCypher UNWIND bulk loader (nodes then edges).
 * Not an ETL pipeline — sink only. See README.md.
 */
const fs = require('fs');

const BATCH_CAP = 1024;
const DEFAULT_CHUNK = 1000;
const IDENT_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;
const EDGE_META = new Set(['src', 'dst', 'type', 'id', 'src_label', 'dst_label']);

function chunk(items, size) {
  const n = Number(size);
  if (!Number.isInteger(n) || n < 1) {
    throw new Error(`chunk must be a positive integer, got ${size}`);
  }
  if (n > BATCH_CAP) {
    throw new Error(`chunk ${n} exceeds HydraDB batch cap ${BATCH_CAP}`);
  }
  const out = [];
  for (let i = 0; i < items.length; i += n) {
    out.push(items.slice(i, i + n));
  }
  return out;
}

function groupBy(items, keyFn) {
  const map = new Map();
  for (const item of items) {
    const key = keyFn(item);
    let bucket = map.get(key);
    if (!bucket) {
      bucket = [];
      map.set(key, bucket);
    }
    bucket.push(item);
  }
  return map;
}

function validateIdentifier(name, field = 'identifier') {
  if (typeof name !== 'string' || !IDENT_RE.test(name)) {
    throw new Error(`${field} must match ${IDENT_RE}: ${JSON.stringify(name)}`);
  }
  return name;
}

function assertWholeNumber(value, field) {
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 0) {
    throw new Error(`${field} must be a non-negative integer, got ${JSON.stringify(value)}`);
  }
}

/** Hydra OSS property types: integer, float, boolean, string — no list/vector/object. */
function assertScalarProp(value, field) {
  if (typeof value === 'string' || typeof value === 'boolean') return;
  if (typeof value === 'number' && Number.isFinite(value)) return;
  throw new Error(
    `${field} must be string|number|boolean (Hydra has no list/vector props): ${JSON.stringify(value)}`,
  );
}

function assertRowScalars(row, skipKeys) {
  for (const [k, v] of Object.entries(row)) {
    if (skipKeys.has(k)) continue;
    validateIdentifier(k, 'property');
    assertScalarProp(v, k);
  }
}

function validateNodeRow(row) {
  if (!row || typeof row !== 'object' || Array.isArray(row)) {
    throw new Error(`node row must be an object, got ${JSON.stringify(row)}`);
  }
  assertWholeNumber(row.id, 'id');
  validateIdentifier(row.label, 'label');
  assertRowScalars(row, new Set(['id', 'label']));
  return row;
}

function validateEdgeRow(row) {
  if (!row || typeof row !== 'object' || Array.isArray(row)) {
    throw new Error(`edge row must be an object, got ${JSON.stringify(row)}`);
  }
  assertWholeNumber(row.src, 'src');
  assertWholeNumber(row.dst, 'dst');
  validateIdentifier(row.type, 'type');
  if (row.id !== undefined) assertWholeNumber(row.id, 'id');
  if (row.src_label !== undefined) validateIdentifier(row.src_label, 'src_label');
  if (row.dst_label !== undefined) validateIdentifier(row.dst_label, 'dst_label');
  assertRowScalars(row, EDGE_META);
  return row;
}

function edgeNeedsPropPath(row) {
  return Object.keys(row).some((k) => k !== 'src' && k !== 'dst' && k !== 'type');
}

function edgePropertyKeys(rows) {
  const keys = new Set();
  for (const row of rows) {
    for (const key of Object.keys(row)) {
      if (EDGE_META.has(key)) continue;
      keys.add(key);
    }
  }
  return [...keys].sort();
}

function parseJsonl(text, validateRow) {
  const rows = [];
  const lines = String(text).split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i].trim();
    if (!line) continue;
    let obj;
    try {
      obj = JSON.parse(line);
    } catch (err) {
      throw new Error(`jsonl line ${i + 1}: ${err.message}`);
    }
    rows.push(validateRow(obj));
  }
  return rows;
}

function readJsonlFile(filePath, validateRow) {
  const text = fs.readFileSync(filePath, 'utf8');
  return parseJsonl(text, validateRow);
}

function propertyKeys(rows) {
  const keys = new Set();
  for (const row of rows) {
    for (const key of Object.keys(row)) {
      if (key === 'id' || key === 'label') continue;
      validateIdentifier(key, 'property');
      keys.add(key);
    }
  }
  return [...keys].sort();
}

function buildNodeQuery(label, props) {
  validateIdentifier(label, 'label');
  const assignments = [`n:${label}`];
  for (const prop of props) {
    validateIdentifier(prop, 'property');
    assignments.push(`n.${prop} = row.${prop}`);
  }
  return (
    `UNWIND $rows AS row MERGE (n {id: row.id}) SET ${assignments.join(', ')}`
  );
}

/**
 * Topology-only: CREATE endpoints by id.
 * With props/id/labels: MATCH labelled endpoints + MERGE edge by id + SET props
 * (cypher-compat batch form).
 */
function buildEdgeQuery(type, opts = {}) {
  validateIdentifier(type, 'type');
  if (!opts.withProps) {
    return (
      `UNWIND $rows AS row CREATE (a {id: row.src})-[:${type}]->(b {id: row.dst})`
    );
  }
  const srcLabel = validateIdentifier(opts.srcLabel, 'src_label');
  const dstLabel = validateIdentifier(opts.dstLabel, 'dst_label');
  const props = opts.props || [];
  let q =
    `UNWIND $rows AS row MATCH (a:${srcLabel} {id: row.src}), (b:${dstLabel} {id: row.dst}) ` +
    `MERGE (a)-[r:${type} {id: row.id}]->(b)`;
  if (props.length) {
    const sets = props.map((p) => {
      validateIdentifier(p, 'property');
      return `r.${p} = row.${p}`;
    });
    q += ` SET ${sets.join(', ')}`;
  }
  return q;
}

function nodeParams(rows) {
  return rows.map((row) => {
    const out = { id: row.id };
    for (const [k, v] of Object.entries(row)) {
      if (k === 'id' || k === 'label') continue;
      out[k] = v;
    }
    return out;
  });
}

function edgeParams(rows, withProps) {
  return rows.map((row) => {
    if (!withProps) {
      return { src: row.src, dst: row.dst };
    }
    const out = { id: row.id, src: row.src, dst: row.dst };
    for (const [k, v] of Object.entries(row)) {
      if (EDGE_META.has(k)) continue;
      out[k] = v;
    }
    return out;
  });
}

function enrichEdges(edges, nodes) {
  const labelById = new Map();
  for (const n of nodes) {
    labelById.set(n.id, n.label);
  }
  return edges.map((row, idx) => {
    if (!edgeNeedsPropPath(row)) return row;
    const srcLabel = row.src_label || labelById.get(row.src);
    const dstLabel = row.dst_label || labelById.get(row.dst);
    if (row.id === undefined) {
      throw new Error(
        `edge[${idx}] with properties/id/labels requires integer id (relationship id)`,
      );
    }
    if (!srcLabel || !dstLabel) {
      throw new Error(
        `edge[${idx}] id=${row.id}: need src_label/dst_label (or matching nodes.jsonl ids)`,
      );
    }
    return { ...row, src_label: srcLabel, dst_label: dstLabel };
  });
}

async function postQuery(cfg, query, parameters) {
  const base = String(cfg.url).replace(/\/$/, '');
  const url = `${base}/v1/graphs/${encodeURIComponent(cfg.graphId)}/query`;
  const headers = {
    'Content-Type': 'application/json',
    'X-Graph-Namespace': cfg.namespace,
  };
  if (cfg.token) {
    headers.Authorization = `Bearer ${cfg.token}`;
  }
  const res = await fetch(url, {
    method: 'POST',
    headers,
    body: JSON.stringify({
      cell_id: cfg.cellId,
      query,
      parameters,
    }),
  });
  const text = await res.text();
  if (!res.ok) {
    throw new Error(`hydradb_http_${res.status}:${text.slice(0, 400)}`);
  }
  try {
    return JSON.parse(text);
  } catch {
    return { raw: text };
  }
}

async function runBulkLoad(cfg) {
  const chunkSize = cfg.chunk ?? DEFAULT_CHUNK;
  const nodes = readJsonlFile(cfg.nodesPath, validateNodeRow);
  const edges = enrichEdges(readJsonlFile(cfg.edgesPath, validateEdgeRow), nodes);

  let nodeBatches = 0;
  let edgeBatches = 0;

  const byLabel = groupBy(nodes, (r) => r.label);
  for (const [label, labelRows] of byLabel) {
    const props = propertyKeys(labelRows);
    const query = buildNodeQuery(label, props);
    for (const part of chunk(labelRows, chunkSize)) {
      await postQuery(cfg, query, { rows: nodeParams(part) });
      nodeBatches += 1;
    }
  }

  const byEdgeGroup = groupBy(edges, (r) => {
    if (!edgeNeedsPropPath(r)) return `topo\0${r.type}`;
    return `prop\0${r.type}\0${r.src_label}\0${r.dst_label}`;
  });
  for (const [, groupRows] of byEdgeGroup) {
    const sample = groupRows[0];
    const withProps = edgeNeedsPropPath(sample);
    const props = withProps ? edgePropertyKeys(groupRows) : [];
    const query = buildEdgeQuery(sample.type, {
      withProps,
      srcLabel: sample.src_label,
      dstLabel: sample.dst_label,
      props,
    });
    for (const part of chunk(groupRows, chunkSize)) {
      await postQuery(cfg, query, { rows: edgeParams(part, withProps) });
      edgeBatches += 1;
    }
  }

  return {
    nodeRows: nodes.length,
    edgeRows: edges.length,
    nodeBatches,
    edgeBatches,
  };
}

function envOr(flagValue, envName, fallback) {
  if (flagValue !== undefined && flagValue !== null && flagValue !== '') {
    return flagValue;
  }
  if (process.env[envName]) return process.env[envName];
  return fallback;
}

function parseArgs(argv) {
  const args = [...argv];
  const flags = {};
  while (args.length) {
    const key = args.shift();
    if (!key.startsWith('--')) {
      throw new Error(`unexpected argument ${key}`);
    }
    if (args.length === 0 || String(args[0]).startsWith('--')) {
      throw new Error(`${key} requires a value`);
    }
    flags[key.slice(2)] = args.shift();
  }

  const nodesPath = flags.nodes;
  const edgesPath = flags.edges;
  const url = envOr(flags.url, 'GRAPH_HTTP_URL');
  const token = envOr(flags.token, 'GRAPH_AUTH_TOKEN', '');
  const namespace = envOr(flags.namespace, 'GRAPH_NAMESPACE', 'aura-lab');
  const graphId = envOr(flags['graph-id'], 'GRAPH_ID', 'default');
  const cellId = envOr(flags['cell-id'], 'GRAPH_CELL_ID', 'cell-0');
  const chunkRaw = flags.chunk ?? String(DEFAULT_CHUNK);
  const chunkSize = Number(chunkRaw);

  if (!nodesPath) throw new Error('--nodes is required');
  if (!edgesPath) throw new Error('--edges is required');
  if (!url) {
    throw new Error('--url or GRAPH_HTTP_URL is required');
  }
  if (!Number.isInteger(chunkSize) || chunkSize < 1 || chunkSize > BATCH_CAP) {
    throw new Error(`--chunk must be 1..${BATCH_CAP}`);
  }

  return {
    nodesPath,
    edgesPath,
    url,
    token,
    namespace,
    graphId,
    cellId,
    chunk: chunkSize,
  };
}

async function main(argv = process.argv.slice(2)) {
  const cfg = parseArgs(argv);
  const summary = await runBulkLoad(cfg);
  process.stdout.write(
    `unwind-bulk-load ok nodes=${summary.nodeRows} edges=${summary.edgeRows} ` +
      `node_batches=${summary.nodeBatches} edge_batches=${summary.edgeBatches}\n`,
  );
}

module.exports = {
  BATCH_CAP,
  DEFAULT_CHUNK,
  EDGE_META,
  chunk,
  groupBy,
  parseArgs,
  parseJsonl,
  buildNodeQuery,
  buildEdgeQuery,
  edgeNeedsPropPath,
  edgePropertyKeys,
  enrichEdges,
  assertScalarProp,
  validateIdentifier,
  validateNodeRow,
  validateEdgeRow,
  runBulkLoad,
  postQuery,
  main,
};

if (require.main === module) {
  main().catch((err) => {
    process.stderr.write(String(err && err.stack ? err.stack : err) + '\n');
    process.exit(1);
  });
}
