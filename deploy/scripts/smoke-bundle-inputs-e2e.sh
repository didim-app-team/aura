#!/usr/bin/env bash
# Lab E2E: bundle input items · personal secrets · bindings → mcp-invoke-rpc value choice.
# Contract: deploy/docs/bundle-inputs-user-secrets.md §4.2 · §11 step 8.
# Needs (live): ns aura-mcp-secrets + RBAC, control DDL, control-admin/resolve images and
# mcp-invoke archives from this branch. Static only: SMOKE_BUNDLE_INPUTS_STATIC=1
#
# The test MCP returns sha256 fingerprints (first 12 hex) of what it received — never the values.
# Every run deletes what it created (pass or fail): e2e-*-<run> source_meta rows (+ACL/bindings
# via cascade), e2e principals' personal secrets, the shared Secret and the RustFS bundles.
# Keep them for debugging: SMOKE_KEEP_DATA=1.
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
NS="${AURA_NS:-aura}"
DOC="$ROOT/deploy/docs/bundle-inputs-user-secrets.md"
NODE_IMAGE="${SMOKE_NODE_IMAGE:-node:22-alpine}"
ADMIN_BASE="${ADMIN_BASE:-http://aura-control-admin.${NS}.svc.cluster.local:8080}"
ROUTER_URL="${FISSION_ROUTER_URL:-http://router-internal.fission.svc:8889}"
MCP_FUNCTION="${SMOKE_MCP_FUNCTION:-aura-mcp-invoke-rpc}"
POD=""
RUN_ID=""
TENANT="${AURA_TENANT_ID:-11111111-1111-4111-8111-111111111111}"
AWSCLI_IMAGE="${AURA_AWSCLI_IMAGE:-amazon/aws-cli:2.27.25}"
S3_ENDPOINT="${AURA_S3_ENDPOINT:-http://rustfs.${NS}.svc.cluster.local:9000}"

fail() { echo "FAIL: $*" >&2; exit 1; }
ok() { echo "OK: $*"; }

echo "== 0 static =="
[[ -f "$DOC" ]] || fail "missing $DOC"
grep -q 'smoke-bundle-inputs-e2e' "$DOC" || fail "design doc must name smoke-bundle-inputs-e2e"
ok "docs"
if [[ "${SMOKE_BUNDLE_INPUTS_STATIC:-}" == "1" ]]; then
  echo "smoke-bundle-inputs-e2e: PASS (static only)"
  exit 0
fi

command -v kubectl >/dev/null || fail "need kubectl"
kubectl get ns aura-mcp-secrets >/dev/null 2>&1 || fail "ns aura-mcp-secrets missing — kubectl apply -k deploy/k8s/mcp-input-secrets"
kubectl -n "$NS" rollout status deploy/aura-control-admin --timeout=120s >/dev/null || fail "control-admin not Ready"

psql_lab() {
  local pg
  pg="$(kubectl -n "$NS" get pod -l cnpg.io/cluster=aura-pg,role=primary -o name | head -1)"
  [[ -n "$pg" ]] || return 1
  kubectl -n "$NS" exec -i "$pg" -c postgres -- psql -U postgres -d aura -v ON_ERROR_STOP=1 -At "$@"
}

# Delete everything this run created. Names carry the run id, so other data is never touched.
cleanup_data() {
  [[ -n "$RUN_ID" ]] || return 0
  [[ "$RUN_ID" =~ ^[a-z0-9]+$ ]] || { echo "WARN: bad run id, skip cleanup" >&2; return 0; }
  if [[ "${SMOKE_KEEP_DATA:-}" == "1" ]]; then
    echo "KEEP: data of run $RUN_ID (SMOKE_KEEP_DATA=1)"
    return 0
  fi
  local like="e2e-%-${RUN_ID}" k8s uris
  k8s="$(psql_lab -c "SELECT k8s_name FROM control_user_secrets WHERE principal_id LIKE '${like}'" || true)"
  uris="$(psql_lab -c "SELECT bundle_uri FROM source_meta WHERE name LIKE '${like}' AND bundle_uri LIKE 's3://%'" || true)"
  psql_lab <<SQL >/dev/null || echo "WARN: PG cleanup failed for run $RUN_ID" >&2
BEGIN;
DELETE FROM control_input_bindings
 WHERE principal_id LIKE '${like}'
    OR source_meta_id IN (SELECT id FROM source_meta WHERE name LIKE '${like}');
DELETE FROM source_meta WHERE name LIKE '${like}';
DELETE FROM control_user_secrets WHERE principal_id LIKE '${like}';
COMMIT;
SQL
  # shellcheck disable=SC2086
  kubectl -n aura-mcp-secrets delete secret "e2e-inputs-${RUN_ID}" $k8s \
    --ignore-not-found >/dev/null 2>&1 || echo "WARN: Secret cleanup failed for run $RUN_ID" >&2
  if [[ -n "$uris" ]]; then
    local s3pod="aura-smoke-s3gc-$$" ak sk keys
    ak="$(kubectl -n "$NS" get secret aura-object-store-creds -o jsonpath='{.data.ACCESS_KEY_ID}' | base64 -d)"
    sk="$(kubectl -n "$NS" get secret aura-object-store-creds -o jsonpath='{.data.ACCESS_SECRET_KEY}' | base64 -d)"
    keys="$(sed 's|^s3://||' <<<"$uris" | tr '\n' ' ')"
    if kubectl -n "$NS" run "$s3pod" --restart=Never --image="$AWSCLI_IMAGE" \
         --env="AWS_ACCESS_KEY_ID=$ak" --env="AWS_SECRET_ACCESS_KEY=$sk" --env="AWS_DEFAULT_REGION=us-east-1" \
         --command -- sleep 300 >/dev/null 2>&1 \
       && kubectl -n "$NS" wait --for=condition=Ready "pod/$s3pod" --timeout=120s >/dev/null 2>&1; then
      kubectl -n "$NS" exec "$s3pod" -- sh -c '
        for k in "$@"; do aws --endpoint-url "$0" s3 rm "s3://$k" >/dev/null || exit 1; done
      ' "$S3_ENDPOINT" $keys || echo "WARN: RustFS cleanup failed for run $RUN_ID" >&2
    else
      echo "WARN: RustFS cleanup pod failed for run $RUN_ID" >&2
    fi
    kubectl -n "$NS" delete pod "$s3pod" --ignore-not-found --wait=false >/dev/null 2>&1 || true
  fi
  echo "CLEANUP: run $RUN_ID data deleted"
}

cleanup() {
  cleanup_data || true
  [[ -n "$POD" ]] && kubectl -n "$NS" delete pod "$POD" --ignore-not-found --wait=false >/dev/null 2>&1 || true
}
trap cleanup EXIT

INNER="$(mktemp)"
cat >"$INNER" <<'JSEOF'
'use strict';
const crypto = require('crypto');
const ADMIN = process.env.ADMIN_BASE;
const ROUTER = process.env.ROUTER_URL;
const FN = process.env.MCP_FUNCTION;
const BEARER = process.env.BEARER;
const T = process.env.TENANT_ID;
const RUN = Date.now().toString(36);
console.log(`RUN_ID=${RUN}`); // outer script deletes this run's data on exit
const A = `e2e-inputs-a-${RUN}`;
const B = `e2e-inputs-b-${RUN}`;
const fp = (v) => crypto.createHash('sha256').update(String(v)).digest('hex').slice(0, 12);

const BUNDLE = `'use strict';
const crypto = require('crypto');
const fp = (v) => v == null ? null : crypto.createHash('sha256').update(String(v)).digest('hex').slice(0, 12);
exports.factory = (cfg, secrets) => ({
  async listTools() { return { ok: true, tools: [{ name: 'whoami', inputSchema: { type: 'object' } }] }; },
  async runTool() { return { ok: true, token_fp: fp(secrets && secrets.token), region: cfg.region || null }; },
});
`;

function assert(cond, msg) {
  if (!cond) throw new Error(msg);
}

async function api(method, p, body, principal) {
  const res = await fetch(`${ADMIN}${p}`, {
    method,
    headers: {
      authorization: `Bearer ${BEARER}`,
      'x-aura-tenant-id': T,
      ...(principal ? { 'x-aura-principal-id': principal } : {}),
      'content-type': 'application/json',
    },
    body: body == null ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  let json = {};
  try { json = text ? JSON.parse(text) : {}; } catch { json = { raw: text }; }
  return { status: res.status, body: json };
}

// Overlay tenant: a call made through an agent runs as the delegated principal P(principal, agent)
// — the same id the agent resolve hands its executor (overlay.md §4). Admin issues/looks it up.
async function actingPrincipal(principal, agent) {
  if (!agent) return principal;
  const d = await api('POST', '/v1/principals/delegations', { on_behalf_of: principal, agent_source_id: agent });
  assert(d.status === 200, `delegation ${d.status} ${JSON.stringify(d.body)}`);
  return d.body.principal_id;
}

async function call(server, principal, version = '1', agent) {
  const res = await fetch(`${ROUTER}/fission-function/${FN}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      server, version, action: 'call', tool: 'whoami', input: {},
      principal: { id: await actingPrincipal(principal, agent), tenant_id: T },
    }),
  });
  const raw = await res.json().catch(() => ({}));
  // RPC Function answers mcp.invoke.done|error with fields at top level or under payload.
  const body = { ...raw, ...(raw.payload || {}) };
  const r = body.result || {};
  return { status: res.status, body, token_fp: r.token_fp, region: r.region };
}

async function register(name, extra, version = '1') {
  const bytes = Buffer.from(BUNDLE);
  const signed = await api('POST', '/v1/bundles/presign', { kind: 'mcp', name, version });
  assert(signed.status < 400, `presign ${signed.status}`);
  const up = await fetch(signed.body.upload_url, { method: 'PUT', headers: signed.body.headers || {}, body: bytes });
  assert(up.ok, `upload ${up.status}`);
  const created = await api('POST', '/v1/sources', {
    kind: 'mcp', name, version, runtime: 'nodejs', entrypoint: 'main:factory',
    bundle_uri: signed.body.bundle_uri,
    checksum: 'sha256:' + crypto.createHash('sha256').update(bytes).digest('hex'),
    sig_uri: `${signed.body.bundle_uri}.sig`,
    ...extra,
  });
  assert(created.status === 201, `create ${name} ${created.status} ${JSON.stringify(created.body)}`);
  // Live resolve enforces MCP grants (AURA_ACL_ENFORCE=1): open the test MCP to the tenant.
  const acl = await api('PUT', `/v1/sources/${created.body.source.id}/acl`, { grants: [{ visibility: 'tenant' }] });
  assert(acl.status < 300, `acl ${name} ${acl.status} ${JSON.stringify(acl.body)}`);
  return created.body.source.id;
}

(async () => {
  const INPUTS = [
    { name: 'token', label: 'E2E 토큰', type: 'string', secret: true, required: true, user_editable: true },
    { name: 'region', type: 'select', options: ['us', 'eu'], user_editable: true },
  ];
  const shared = `e2e-inputs-${RUN}`;
  const put = await api('PUT', `/v1/secrets/${shared}`, { scope: 'shared', data: { token: 'admin-value' } });
  assert(put.status === 200, `shared secret ${put.status} ${JSON.stringify(put.body)}`);
  console.log('OK_SHARED_SECRET');

  // Locked required item without admin value → activate refused.
  const lockedId = await register(`e2e-locked-${RUN}`, {
    inputs: [{ name: 'token', type: 'string', secret: true, required: true }],
  });
  const lockedAct = await api('POST', `/v1/sources/${lockedId}/activate`);
  const scoped = (await api('GET', '/v1/sources/' + lockedId + '/overlays')).body.overlay_mode === true;
  if (scoped) assert(lockedAct.status === 200,'pending admin setup');
  else assert(lockedAct.status === 422 && lockedAct.body.error === 'inputs_admin_value_missing', `locked activate ${lockedAct.status}`);
  console.log('OK_ACTIVATE_GATE');

  const mcp = `e2e-inputs-${RUN}`;
  const id = await register(mcp, {
    inputs: INPUTS, config: { region: 'us' },
    secret_refs: { token: `k8s:secret/aura-mcp-secrets/${shared}#token` },
  });
  const act = await api('POST', `/v1/sources/${id}/activate`);
  assert(act.status === 200, `activate ${act.status} ${JSON.stringify(act.body)}`);
  console.log('OK_REGISTER_INPUTS');

  let r = await call(mcp, A);
  assert(r.token_fp === fp('admin-value') && r.region === 'us', `admin value: ${JSON.stringify(r.body)}`);
  console.log('OK_ADMIN_VALUE');

  const mine = await api('POST', '/v1/me/secrets', { name: 'my e2e token', value: 'a-personal' }, A);
  assert(mine.status === 201, `personal secret ${mine.status}`);
  async function draft(principal,suffix) {
    const created=await api('POST','/v1/sources',{
      kind:'agent',name:'e2e-draft-'+suffix+'-'+RUN,version:'1',entrypoint:'aura:createAgent',
      runtime:'nodejs',ephemeral:true,config:{tools:[{server:mcp,version:'1'}]}
    },principal);
    const key=created.body.source.id;
    assert((await api('POST','/v1/sources/'+key+'/activate',null,principal)).status===200,'activate draft');
    return key;
  }
  const ctx=scoped ? await draft(A,'first') : undefined;
  const bind = await api('PUT', `/v1/me/inputs/${id}${ctx ? '?agent=' + ctx : ''}`, {
    bindings: { token: { user_secret_id: mine.body.secret.id }, region: { value: 'eu' } },
  }, A);
  assert(bind.status === 200, `bind ${bind.status} ${JSON.stringify(bind.body)}`);
  if (scoped) {
    const other=await draft(A,'second');
    const key=await api('POST','/v1/me/secrets',{name:'second',value:'a-second'},A);
    const put=await api('PUT','/v1/me/inputs/'+id+'?agent='+other,{bindings:{token:{user_secret_id:key.body.secret.id}}},A);
    assert(put.status===200 && (await call(mcp,A,'1',other)).token_fp===fp('a-second'),'second agent');
    assert((await call(mcp,A)).token_fp===fp('admin-value'),'direct MCP must skip overlays');
  }
  r = await call(mcp, A,'1',ctx);
  assert(r.token_fp === fp('a-personal') && r.region === 'eu', `binding wins: ${JSON.stringify(r.body)}`);
  console.log('OK_BINDING_WINS');

  // Bindings are per version id: v2 of the same MCP starts from the admin value; v1 keeps mine.
  const idV2 = await register(mcp, {
    inputs: INPUTS, config: { region: 'us' },
    secret_refs: { token: `k8s:secret/aura-mcp-secrets/${shared}#token` },
  }, '2');
  assert((await api('POST', `/v1/sources/${idV2}/activate`)).status === 200, 'activate v2');
  r = await call(mcp, A, '2');
  assert(r.token_fp === fp('admin-value') && r.region === 'us', `v2 no carry-over: ${JSON.stringify(r.body)}`);
  r = await call(mcp, A, '1',ctx);
  assert(r.token_fp === fp('a-personal') && r.region === 'eu', `v1 keeps binding: ${JSON.stringify(r.body)}`);
  console.log('OK_BINDING_PER_VERSION');

  r = await call(mcp, B);
  assert(r.token_fp === fp('admin-value') && r.region === 'us', `other principal: ${JSON.stringify(r.body)}`);
  console.log('OK_OTHER_PRINCIPAL_ADMIN');

  const stolen = await api('PUT', `/v1/me/inputs/${id}${scoped ? '?agent=' + (await draft(B,'third')) : ''}`, { bindings: { token: { user_secret_id: mine.body.secret.id } } }, B);
  assert(stolen.status === 403 && stolen.body.error === 'secret_forbidden', `foreign secret ${stolen.status}`);
  console.log('OK_SECRET_FORBIDDEN');

  const del = await api('DELETE', `/v1/me/secrets/${mine.body.secret.id}`, null, A);
  assert(del.status === 409 && del.body.error === 'secret_in_use', `delete in use ${del.status}`);
  const delForce = await api('DELETE', `/v1/me/secrets/${mine.body.secret.id}?force=true`, null, A);
  assert(delForce.status === (scoped ? 409 : 200), `delete force ${delForce.status}`);
  r = await call(mcp, A,'1',ctx);
  assert(r.token_fp === fp(scoped ? 'a-personal':'admin-value') && r.region === 'eu', `after unbind: ${JSON.stringify(r.body)}`);
  console.log('OK_DELETE_POLICY');

  // No admin value + user_editable → runs only with a binding.
  const mcp2 = `e2e-inputs-req-${RUN}`;
  const id2 = await register(mcp2, { inputs: [INPUTS[0]] });
  assert((await api('POST', `/v1/sources/${id2}/activate`)).status === 200, 'activate req');
  r = await call(mcp2, B);
  assert(r.body.error === 'inputs_required' && JSON.stringify(r.body.inputs) === '["token"]', `inputs_required: ${r.status} ${JSON.stringify(r.body)}`);
  console.log('OK_INPUTS_REQUIRED');

  const agent = await api('POST', '/v1/sources', {
    kind: 'agent', name: `e2e-inputs-agent-${RUN}`, version: '1', entrypoint: 'aura:createAgent', runtime: 'nodejs',
    config: { tools: [{ server: mcp2, version: '1' }], visibility: 'tenant' },
  });
  assert(agent.status === 201, `agent ${agent.status}`);
  assert((await api('POST', `/v1/sources/${agent.body.source.id}/activate`)).status === 200, 'agent activate');
  const check = await api('GET', `/v1/me/inputs/check?agent=e2e-inputs-agent-${RUN}&version=1`, null, B);
  assert(check.status === 200 && check.body.missing.length === 1 && check.body.missing[0].input === 'token' && check.body.missing[0].source_id === id2, `check ${JSON.stringify(check.body)}`);
  console.log('OK_PRECHAT_CHECK');
})().catch((e) => {
  console.error('FAIL_INNER', e.message);
  process.exit(1);
});
JSEOF

POD="aura-smoke-bundle-inputs-$$"
kubectl -n "$NS" run "$POD" --restart=Never --image="$NODE_IMAGE" --command -- sleep 900 >/dev/null
kubectl -n "$NS" wait --for=condition=Ready "pod/$POD" --timeout=90s >/dev/null
kubectl -n "$NS" cp "$INNER" "$POD:/tmp/inner.js"
rm -f "$INNER"

OUT=$(kubectl -n "$NS" exec "$POD" -- env \
  ADMIN_BASE="$ADMIN_BASE" ROUTER_URL="$ROUTER_URL" MCP_FUNCTION="$MCP_FUNCTION" \
  BEARER="${AURA_ADMIN_BEARER:-ops-dev-token}" \
  TENANT_ID="$TENANT" \
  node /tmp/inner.js 2>&1) || {
  RUN_ID="$(sed -n 's/^RUN_ID=//p' <<<"$OUT" | head -1)"
  printf '%s\n' "$OUT"
  fail "inner failed"
}
RUN_ID="$(sed -n 's/^RUN_ID=//p' <<<"$OUT" | head -1)"
printf '%s\n' "$OUT"
for m in OK_SHARED_SECRET OK_ACTIVATE_GATE OK_REGISTER_INPUTS OK_ADMIN_VALUE OK_BINDING_WINS OK_BINDING_PER_VERSION \
         OK_OTHER_PRINCIPAL_ADMIN OK_SECRET_FORBIDDEN OK_DELETE_POLICY OK_INPUTS_REQUIRED OK_PRECHAT_CHECK; do
  grep -q "$m" <<<"$OUT" || fail "missing $m"
done
echo "smoke-bundle-inputs-e2e: PASS"
