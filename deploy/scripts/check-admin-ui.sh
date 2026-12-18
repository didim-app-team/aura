#!/usr/bin/env bash
# M6.1 gate: Admin UI React · admin-ui.md · GET /v1/audit · Vitest + build.
# Exit 0 on PASS. live Garage/Pooler CI not required (injectable).
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
DOC="$ROOT/deploy/docs/admin-ui.md"
MVP="$ROOT/deploy/docs/admin-ui-mvp.md"
SQL="$ROOT/deploy/sql/control_meta.sql"
ARCH="$ROOT/ARCHITECTURE.md"
ROADMAP="$ROOT/ROADMAP.md"
AGENTS="$ROOT/AGENTS.md"
DESIGN_CTRL="$ROOT/services/control/DESIGN.md"
DESIGN_UI="$ROOT/services/admin-ui/DESIGN.md"
CTRL="$ROOT/services/control"
UI="$ROOT/services/admin-ui"

fail() { echo "FAIL: $*" >&2; exit 1; }
ok() { echo "OK: $*"; }

[[ -f "$DOC" ]] || fail "missing $DOC"
[[ -f "$MVP" ]] || fail "missing $MVP (historical snapshot)"
[[ -f "$SQL" ]] || fail "missing $SQL"
[[ -f "$DESIGN_CTRL" ]] || fail "missing $DESIGN_CTRL"
[[ -f "$DESIGN_UI" ]] || fail "missing $DESIGN_UI"
[[ -f "$CTRL/Dockerfile" ]] || fail "missing control Dockerfile"
[[ -f "$CTRL/src/lib.rs" ]] || fail "missing control Rust lib"
[[ ! -d "$CTRL/js" ]] || fail "control/js must be removed"
[[ -f "$UI/package.json" ]] || fail "missing admin-ui package.json"
[[ -f "$UI/src/main.tsx" ]] || fail "missing admin-ui src/main.tsx"
[[ -f "$UI/src/lib/schemas.ts" ]] || fail "missing schemas.ts"
[[ -f "$UI/src/lib/api.ts" ]] || fail "missing api.ts"

# Doc contracts
grep -Eqi 'pending.*active|activate' "$DOC" || fail "doc must lock activate status machine"
grep -Eqi 'checksum|sha256|Garage|GetObject' "$DOC" || fail "doc must lock server-side checksum"
grep -Eqi 'tenant_meta|DISTINCT' "$DOC" || fail "doc must lock tenant picker source"
if grep -Eqi 'AURA_ADMIN_TENANT_IDS' "$DOC"; then
  fail "AURA_ADMIN_TENANT_IDS removed — use tenant_meta"
fi
grep -Eqi 'control_audit' "$DOC" || fail "doc must name control_audit"
grep -Eq 'GET.*/v1/audit|/v1/audit' "$DOC" || fail "doc must list GET /v1/audit"
grep -Eq 'POST.*/v1/sources|/activate|/overlays' "$DOC" || fail "doc must list admin HTTP paths"
grep -Eqi 'Non-goals' "$DOC" || fail "doc must state Non-goals"
grep -Eqi 'Chat UI|tenants/ACL|과금' "$DOC" || fail "doc must exclude Chat UI / tenants ACL / billing"
grep -Eqi 'PostgreSQL|PG' "$DOC" || fail "doc must lock PG as SoR"
grep -Eqi 'NATS.*KV|JetStream KV|quota' "$DOC" || fail "doc must discuss NATS KV quota"
grep -Eqi 'Gateway만|Gateway only|aura.rpc.gateway.quota' "$DOC" || fail "doc must lock Phase2 quota via Gateway"
grep -Eqi 'nats-rpc-bridge|rpc-bridge' "$DOC" || fail "doc must route quota via rpc-bridge"
grep -Eqi 'React|Vite|Tailwind|Zod|TanStack|Zustand' "$DOC" || fail "doc must lock React stack"

# DDL (apply ensure · wipe = init-control-meta.sh)
grep -Eq 'CREATE TABLE( IF NOT EXISTS)? control_audit' "$SQL" || fail "SQL must create control_audit"
grep -q 'FORCE ROW LEVEL SECURITY' "$SQL" || fail "SQL must FORCE RLS"

# ARCHITECTURE / ROADMAP / AGENTS
grep -Eqi 'aura-control-admin|admin-ui\.md|control_audit' "$ARCH" \
  || fail "ARCHITECTURE must cite control-admin / admin-ui / control_audit"
grep -Eqi 'admin-ui\.md|M6\.1|관리 UI' "$ROADMAP" || fail "ROADMAP must cite Admin UI M6.1"
grep -Eqi 'admin-ui\.md|admin-ui' "$AGENTS" || fail "AGENTS must list admin-ui docs/path"

# DESIGN
grep -Eqi 'pooler-lookup|control_audit|GET /v1/audit|/v1/audit|aura-control-admin' "$DESIGN_CTRL" \
  || fail "control DESIGN must name audit / Rust admin"
grep -q '## Commands' "$DESIGN_CTRL" || fail "control DESIGN Commands"
grep -q '## Commands' "$DESIGN_UI" || fail "admin-ui DESIGN Commands"
grep -Eqi 'Non-goals' "$DESIGN_UI" || fail "admin-ui DESIGN Non-goals"
grep -Eqi 'React|Vite|Zod|TanStack|Zustand' "$DESIGN_UI" || fail "admin-ui DESIGN must name React stack"
grep -Eq 'aura/control-admin:local' "$DESIGN_CTRL" || fail "control DESIGN must name baked image"
grep -Eq 'aura/admin-ui:local' "$DESIGN_UI" || fail "admin-ui DESIGN must name baked image"

# Images (no source/dist ConfigMap)
DEP="$ROOT/deploy/k8s/control-admin/deployment.yaml"
UI_DEP="$ROOT/deploy/k8s/admin-ui/deployment.yaml"
APPLY="$ROOT/deploy/scripts/apply-admin-ui.sh"
[[ -f "$CTRL/Dockerfile" ]] || fail "missing control-admin Dockerfile"
[[ -f "$UI/Dockerfile" ]] || fail "missing admin-ui Dockerfile"
[[ -f "$UI/nginx.conf" ]] || fail "missing admin-ui nginx.conf"
grep -q 'aura-control-admin' "$CTRL/Dockerfile" || fail "control image must run aura-control-admin"
grep -q 'dev.orbstack.icon=' "$CTRL/Dockerfile" || fail "control-admin image must set dev.orbstack.icon"
# Every local module the entrypoint reaches must be COPY'd (a missing one crash-loops the pod).
node - "$CTRL" <<'JS' || fail "control-admin Dockerfile COPY list is missing a required module"
const fs = require('fs');
const path = require('path');
const dir = process.argv[2];
const docker = fs.readFileSync(path.join(dir, 'Dockerfile'), 'utf8');
const seen = new Set();
const missing = [];
const walk = (file) => {
  if (seen.has(file)) return;
  seen.add(file);
  if (!docker.includes(`services/control/${file}`)) missing.push(file);
  const src = fs.readFileSync(path.join(dir, file), 'utf8');
  for (const m of src.matchAll(/require\(\s*['"]\.\/([^'"]+)['"]\s*\)/g)) {
    const name = m[1].endsWith('.js') ? m[1] : `${m[1]}.js`;
    if (fs.existsSync(path.join(dir, name))) walk(name);
  }
};
walk('admin-entrypoint.js');
if (missing.length) {
  console.error(`missing from services/control/Dockerfile COPY: ${missing.join(', ')}`);
  process.exit(1);
}
JS
if grep -Eq 'COPY .*aura-logo\.jpg' "$CTRL/Dockerfile"; then
  fail "control-admin image must not bake the logo file"
fi
grep -q 'listen 8080' "$UI/nginx.conf" || fail "nginx.conf must listen 8080"
[[ -f "$UI/public/aura-logo.jpg" ]] || fail "missing public/aura-logo.jpg"
grep -q 'dev.orbstack.icon=' "$UI/Dockerfile" || fail "admin-ui image must set dev.orbstack.icon"
grep -q 'aura-logo.jpg' "$UI/Dockerfile" || fail "admin-ui image build must require aura-logo.jpg"
grep -q 'aura-logo.jpg' "$UI/index.html" || fail "favicon must use aura-logo.jpg"
grep -q 'aura-logo.jpg' "$UI/src/app/shell.tsx" || fail "header must use aura-logo.jpg"
grep -Eq 'image: ghcr.io/.*/aura-control-admin:sha-*' "$DEP" || fail "control-admin image must be ghcr.io/.../aura-control-admin:sha-**"
grep -Eq 'image: ghcr.io/.*/aura-admin-ui:sha-*' "$UI_DEP" || fail "admin-ui image must be ghcr.io/.../aura-admin-ui:sha-**"
if grep -Eq 'aura-control-admin-app|npm install' "$DEP"; then
  fail "control-admin must not mount source ConfigMap or npm install at start"
fi
if grep -Eq 'aura-admin-ui-dist|aura-admin-ui-nginx' "$UI_DEP"; then
  fail "admin-ui must not mount dist/nginx ConfigMaps"
fi
if grep -Eq 'create configmap aura-control-admin-app|create configmap aura-admin-ui-dist' "$APPLY"; then
  fail "apply-admin-ui.sh must not create code ConfigMaps"
fi
# Deploy must preserve control meta rows; wipe is init-control-meta.sh only.
SQL_CTRL="$ROOT/deploy/sql/control_meta.sql"
RESET_SQL="$ROOT/deploy/sql/control_meta_reset.sql"
INIT="$ROOT/deploy/scripts/init-control-meta.sh"
[[ -f "$SQL_CTRL" ]] || fail "missing $SQL_CTRL"
[[ -f "$RESET_SQL" ]] || fail "missing $RESET_SQL"
[[ -f "$INIT" ]] || fail "missing $INIT"
if grep -Eqi 'DROP[[:space:]]+TABLE' "$SQL_CTRL"; then
  fail "control_meta.sql must not DROP TABLE (apply path preserves data)"
fi
grep -Eqi 'CREATE TABLE IF NOT EXISTS' "$SQL_CTRL" || fail "control_meta.sql must use CREATE TABLE IF NOT EXISTS"
grep -Eqi 'DROP[[:space:]]+TABLE' "$RESET_SQL" || fail "control_meta_reset.sql must DROP TABLE"
grep -q 'control_meta_reset' "$INIT" || fail "init-control-meta.sh must apply control_meta_reset"
if grep -E '^[[:space:]]*(bash[[:space:]]+)?\$\{?ROOT\}?/deploy/scripts/init-control-meta\.sh' "$APPLY" \
  || grep -E '^[[:space:]]*bash[[:space:]].*init-control-meta\.sh' "$APPLY"; then
  fail "apply-admin-ui.sh must not invoke init-control-meta (wipe)"
fi

# Code invariants (admin HTTP server = Rust; checksum activate contract stays in docs)
grep -Eq '/v1/audit|allowed_admin_paths' "$CTRL/src/lib.rs" \
  || fail "Rust control must expose /v1/audit paths"
grep -Eqi 'checksum|sha256|activate' "$DOC" || fail "doc must lock checksum activate"
grep -Eqi 'control_audit' "$DOC" "$DESIGN_CTRL" || fail "docs must name control_audit"
grep -Eq 'x-aura-tenant-id' "$UI/src/lib/api.ts" || fail "admin-ui must send tenant header"
if grep -Eqi 'aura\.rpc\.control\.resolve' "$UI/src/lib/api.ts" "$UI/src"/features/*/*.tsx 2>/dev/null; then
  fail "admin-ui must not call NATS resolve"
fi
grep -Eq 'runtime_in_config_forbidden' "$UI/src/lib/schemas.ts" \
  || fail "schemas must forbid runtime in config"

# Unit + build
(cd "$ROOT" && cargo test -p aura-control --quiet) || fail "cargo test -p aura-control failed"
node "$UI/ui.selftest.cjs" || fail "admin-ui ui.selftest failed"
(
  cd "$UI"
  npm test || fail "admin-ui vitest failed"
  npm run build || fail "admin-ui build failed"
  [[ -f dist/aura-logo.jpg ]] || fail "vite build must copy aura-logo.jpg into dist"
  [[ -f dist/scaffolds/agent-nodejs.zip ]] || fail "vite build must emit scaffold zips"
  [[ -f dist/scaffolds/agent-nodejs/package.json ]] || fail "scaffold mirror must include package.json"
)

ok "admin-ui docs + audit API + React SPA + vitest + build"
echo "check-admin-ui: PASS"
