'use strict';
// Runs inside a pod; started by register-scaffold-bundles.sh.
const fs = require('fs');
const crypto = require('crypto');
const path = require('path');

const ADMIN_BASE = process.env.ADMIN_BASE;
const BEARER = process.env.BEARER;
const TENANT_ID = process.env.TENANT_ID;
const TENANT_NAME = process.env.TENANT_NAME || 'scaffold-lab';
const DIR = process.env.BUNDLE_DIR || '.';
const V = process.env.SCAFFOLD_VERSION || '1';

function sha256Prefixed(buf) {
  return 'sha256:' + crypto.createHash('sha256').update(buf).digest('hex');
}

async function api(method, p, body) {
  const res = await fetch(`${ADMIN_BASE}${p}`, {
    method,
    headers: {
      authorization: `Bearer ${BEARER}`,
      'x-aura-tenant-id': TENANT_ID,
      'content-type': 'application/json',
    },
    body: body == null ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  let json = {};
  try {
    json = text ? JSON.parse(text) : {};
  } catch {
    json = { raw: text };
  }
  return { status: res.status, body: json };
}

async function activateOrReturnExisting(spec, created) {
  if (created.status === 409) {
    console.log('OK_EXISTS_409');
    const listed = await api('GET', `/v1/sources/${spec.kind}/${spec.name}`);
    const row = (listed.body.sources || []).find((s) => s.version === spec.version);
    if (!row) throw new Error('version_exists but list miss');
    if (row.status === 'active') {
      console.log(`OK_ACTIVE id=${row.id}`);
      return row.id;
    }
    const act = await api('POST', `/v1/sources/${row.id}/activate`);
    if (act.status >= 400) {
      throw new Error(`activate-existing ${act.status} ${JSON.stringify(act.body)}`);
    }
    console.log(`OK_ACTIVE id=${row.id}`);
    return row.id;
  }
  if (created.status >= 400) {
    throw new Error(`create ${created.status} ${JSON.stringify(created.body)}`);
  }
  const id = created.body.source && created.body.source.id;
  if (!id) throw new Error('create missing source.id');
  const act = await api('POST', `/v1/sources/${id}/activate`);
  if (act.status >= 400) {
    throw new Error(`activate ${act.status} ${JSON.stringify(act.body)}`);
  }
  console.log(`OK_ACTIVE id=${id}`);
  return id;
}

async function registerOne(spec) {
  const entrypoint = spec.entrypoint || 'main:factory';
  console.log(`== ${spec.kind}/${spec.name}@${spec.version} ==`);

  // Platform createAgent: cfg only — no Garage zip (server markers).
  if (entrypoint === 'aura:createAgent') {
    const created = await api('POST', '/v1/sources', {
      kind: spec.kind,
      name: spec.name,
      version: spec.version,
      entrypoint,
      runtime: spec.runtime,
      config: spec.config || {},
    });
    console.log('OK_CREATE_AGENT_NO_UPLOAD');
    return activateOrReturnExisting(spec, created);
  }

  const bytes = fs.readFileSync(path.join(DIR, spec.zip));
  const checksum = sha256Prefixed(bytes);

  // Same version with the same content is fine; with other content it needs a new version. The server
  // gives no upload address for a registered version (409 version_exists).
  const listed = await api('GET', `/v1/sources/${spec.kind}/${spec.name}`);
  if (listed.status >= 400) throw new Error(`list ${listed.status} ${JSON.stringify(listed.body)}`);
  const row = (listed.body.sources || []).find((s) => s.version === spec.version);
  if (row) {
    if (row.checksum !== checksum) {
      throw new Error(
        `${spec.kind}/${spec.name}@${spec.version} is registered with other content ` +
          `(registered ${row.checksum}, local ${checksum}). Nothing was uploaded. ` +
          'Register the change as a new version: SCAFFOLD_VERSION=<new version>'
      );
    }
    console.log('OK_SAME_CONTENT');
    return activateOrReturnExisting(spec, { status: 409 });
  }

  const signed = await api('POST', '/v1/bundles/presign', {
    kind: spec.kind,
    name: spec.name,
    version: spec.version,
  });
  if (signed.status >= 400) {
    throw new Error(`presign ${signed.status} ${JSON.stringify(signed.body)}`);
  }
  const upload = await fetch(signed.body.upload_url, {
    method: 'PUT',
    headers: signed.body.headers || {},
    body: bytes,
  });
  if (!upload.ok) {
    const t = await upload.text();
    throw new Error(`upload ${upload.status} ${t.slice(0, 200)}`);
  }
  console.log('OK_UPLOAD');

  const created = await api('POST', '/v1/sources', {
    kind: spec.kind,
    name: spec.name,
    version: spec.version,
    entrypoint,
    bundle_uri: signed.body.bundle_uri,
    checksum,
    runtime: spec.runtime,
    config: spec.config || {},
    egress_hosts: spec.egress_hosts,
    inputs: spec.inputs,
    secret_refs: spec.secret_refs,
  });
  // 409 here means someone registered this version after the lookup: do not call that a success.
  if (created.status >= 400) {
    throw new Error(`create ${created.status} ${JSON.stringify(created.body)}`);
  }
  const id = created.body.source && created.body.source.id;
  if (!id) throw new Error('missing source.id');
  console.log(`OK_PENDING id=${id}`);

  const act = await api('POST', `/v1/sources/${id}/activate`);
  if (act.status >= 400) {
    throw new Error(`activate ${act.status} ${JSON.stringify(act.body)}`);
  }
  console.log(`OK_ACTIVE id=${id}`);
  return id;
}

async function main() {
  const hz = await fetch(`${ADMIN_BASE}/healthz`);
  if (!hz.ok) throw new Error(`healthz ${hz.status}`);
  console.log('OK_HEALTHZ');

  const tenant = await api('POST', '/v1/tenants', {
    id: TENANT_ID,
    display_name: TENANT_NAME,
  });
  if (tenant.status >= 400) {
    throw new Error(`tenant ${tenant.status} ${JSON.stringify(tenant.body)}`);
  }
  console.log('OK_TENANT');

  const specs = [
    {
      zip: 'mcp-nodejs.zip',
      kind: 'mcp',
      name: 'naver-search',
      version: V,
      runtime: 'nodejs',
      config: { service: 'webkr', display: 10 },
      inputs: JSON.parse(fs.readFileSync(path.join(DIR, 'mcp-nodejs.schema.json'), 'utf8')),
      secret_refs: {
        client_id: 'k8s:secret/aura-naver-search#client_id',
        client_secret: 'k8s:secret/aura-naver-search#client_secret',
      },
      egress_hosts: ['naverapihub.apigw.ntruss.com:443'],
    },
    {
      zip: 'mcp-python.zip',
      kind: 'mcp',
      name: 'weather',
      version: V,
      runtime: 'python',
      config: { forecast_days: '1', timezone: 'auto' },
      egress_hosts: ['api.open-meteo.com:443'],
    },
    {
      zip: 'agent-nodejs.zip',
      kind: 'agent',
      name: 'research-agent',
      version: `${V}-nodejs`,
      runtime: 'nodejs',
      // Platform LLM path (LangChain createAgent → aura-llm-gateway). No Garage upload.
      entrypoint: 'aura:createAgent',
      config: {
        system_prompt:
          'You are a research agent. Use naver_search and weather tools when helpful.',
        model: 'aura-default',
        tools: [
          { server: 'naver-search', version: V, name: 'naver_search' },
          { server: 'weather', version: V, name: 'weather' },
        ],
      },
    },
    {
      zip: 'agent-python.zip',
      kind: 'agent',
      // Python variant is its own bundle (bundle-identity.md §2 rule 4): name + '-py'.
      name: 'research-agent-py',
      version: V,
      runtime: 'python',
      entrypoint: 'aura:createAgent',
      config: {
        system_prompt:
          'You are a research agent. Use naver_search and weather tools when helpful.',
        model: 'aura-default',
        tools: [
          { server: 'naver-search', version: V, name: 'naver_search' },
          { server: 'weather', version: V, name: 'weather' },
        ],
      },
    },
  ];

  for (const spec of specs) {
    await registerOne(spec);
  }
  console.log('REGISTER_PASS');
}

main().catch((err) => {
  console.error('FAIL:', err && err.message ? err.message : err);
  process.exit(1);
});
