#!/usr/bin/env bash
# M3 static gate: NATS mTLS + secret mask/TTL cache invalidate (ARCHITECTURE §9.2).
# Exit 0 on PASS. Ticket 012df201. Non-goals: live cert CI · F1 · NATS Account · OTel full.
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
DOC="$ROOT/deploy/docs/nats-mtls-secrets.md"
DESIGN="$ROOT/services/control/DESIGN.md"
MASK="$ROOT/crates/aura-otel/src/lib.rs"
CACHE="$ROOT/services/secrets-resolver/select-inputs.js"
TLS_JS="$ROOT/services/nats-tls/nats-tls.js"
TLS_PY="$ROOT/services/nats-tls/nats_tls.py"
TLS_RS="$ROOT/crates/aura-nats/src/lib.rs"
CONF="$ROOT/deploy/k8s/nats-mtls/nats.conf"
CM="$ROOT/deploy/k8s/nats-mtls/configmap-nats-conf.yaml"
SEC="$ROOT/deploy/k8s/nats-mtls/secret-nats-mtls.yaml"
PATCH="$ROOT/deploy/k8s/nats-mtls/statefulset-patch.yaml"
KUST="$ROOT/deploy/k8s/nats-mtls/kustomization.yaml"
ARCH="$ROOT/ARCHITECTURE.md"
ROADMAP="$ROOT/ROADMAP.md"
SETUP="$ROOT/deploy/SETUP.md"
AGENTS="$ROOT/AGENTS.md"

fail() { echo "FAIL: $*" >&2; exit 1; }
ok() { echo "OK: $*"; }

[[ -f "$DOC" ]] || fail "missing $DOC"
[[ -f "$DESIGN" ]] || fail "missing $DESIGN"
[[ -f "$MASK" ]] || fail "missing $MASK"
[[ -f "$CACHE" ]] || fail "missing $CACHE"
for f in "$TLS_JS" "$TLS_PY" "$TLS_RS"; do [[ -f "$f" ]] || fail "missing $f"; done
[[ -f "$CONF" ]] || fail "missing $CONF"
[[ -f "$CM" ]] || fail "missing $CM"
[[ -f "$SEC" ]] || fail "missing $SEC"
[[ -f "$PATCH" ]] || fail "missing $PATCH"
[[ -f "$KUST" ]] || fail "missing $KUST"

# Server mTLS: verify true in conf + ConfigMap
grep -Eq 'verify:[[:space:]]*true' "$CONF" || fail "nats.conf must set verify: true"
grep -Eq 'verify:[[:space:]]*true' "$CM" || fail "ConfigMap must set verify: true"
grep -q 'ca_file' "$CONF" || fail "nats.conf must set ca_file"
grep -q 'cert_file' "$CONF" || fail "nats.conf must set cert_file"
grep -q 'key_file' "$CONF" || fail "nats.conf must set key_file"

# Secret keys present (values must not look like committed live PEMs of long base64)
grep -q 'ca.pem' "$SEC" || fail "Secret must declare ca.pem"
grep -q 'server-cert.pem' "$SEC" || fail "Secret must declare server-cert.pem"
grep -q 'server-key.pem' "$SEC" || fail "Secret must declare server-key.pem"
grep -q 'client-cert.pem' "$SEC" || fail "Secret must declare client-cert.pem"
if grep -Eq 'BEGIN (RSA |EC )?PRIVATE KEY' "$SEC"; then
  fail "Secret must not commit real private key PEM"
fi

# Patch mounts conf + certs; kustomize includes base
grep -q 'aura-nats-mtls-conf' "$PATCH" || fail "patch must mount aura-nats-mtls-conf"
grep -q 'aura-nats-mtls' "$PATCH" || fail "patch must mount aura-nats-mtls secret"
grep -q '../base/nats.yaml' "$KUST" || fail "kustomization must include base nats.yaml"

# Client helpers: same env names everywhere, and no service connects around them
for v in NATS_TLS_CA_FILE NATS_TLS_CERT_FILE NATS_TLS_KEY_FILE; do
  for f in "$TLS_JS" "$TLS_PY" "$TLS_RS" "$DOC"; do grep -q "$v" "$f" || fail "$f must name $v"; done
done
node "$ROOT/services/nats-tls/nats-tls.selftest.js" || fail "nats-tls selftest"
if grep -rnE 'async_nats::connect\(|ConnectOptions::' --include='*.rs' "$ROOT/services" "$ROOT/crates" \
  | grep -v 'crates/aura-nats/'; then
  fail "Rust services must use aura_nats::connect_from_env"
fi
for f in agent-invoke/nodejs/nats-deps.js mcp-invoke/nodejs/handler.js control/admin-entrypoint.js; do
  grep -q 'natsTlsOptions()' "$ROOT/services/$f" || fail "$f must pass natsTlsOptions()"
done
for f in agent-invoke mcp-invoke; do
  grep -q '\*\*_tls_options()' "$ROOT/services/$f/python/nats_deps.py" || fail "$f python must pass _tls_options()"
  grep -q 'nats-tls.js' "$ROOT/deploy/scripts/build-$f-archive.sh" || fail "$f archive must ship nats-tls.js"
  grep -q 'nats_tls.py' "$ROOT/deploy/scripts/build-$f-python-archive.sh" || fail "$f python archive must ship nats_tls.py"
done
grep -q 'nats-tls.js' "$ROOT/services/control/Dockerfile" || fail "control-admin image must ship nats-tls.js"

# Mask + cache
grep -q 'pub fn mask_secrets' "$MASK" || fail "aura-otel must export mask_secrets"
grep -Eq 'authorization|api_key|token' "$MASK" || fail "mask must cover auth/token keys"
grep -q 'Math.min(.*60000)' "$CACHE" || fail "secret cache TTL max must be 60s"

# Docs
grep -Eqi 'Non-goals' "$DOC" || fail "doc must state Non-goals"
grep -q 'verify: true\|verify:    true\|mTLS' "$DOC" || fail "doc must require mTLS verify"
grep -q 'aura.events.control.secrets.rotated' "$DOC" || fail "doc must name rotate subject"
grep -Eq '60|TTL' "$DOC" || fail "doc must state TTL ≤ 60s"
grep -q 'nats-mtls-secrets.md' "$DESIGN" || fail "DESIGN must link nats-mtls-secrets.md"

# Cross-links + ROADMAP checkbox
grep -Eq 'nats-mtls-secrets\.md|nats-mtls' "$ARCH" \
  || fail "ARCHITECTURE must link nats-mtls-secrets"
grep -Eq '\[x\].*NATS mTLS|\[x\].*nats-mtls' "$ROADMAP" \
  || fail "ROADMAP NATS mTLS checkbox must be [x]"
grep -q 'check-nats-mtls-secrets' "$SETUP" || fail "SETUP must name check-nats-mtls-secrets.sh"
grep -Eqi 'NATS mTLS|nats-mtls' "$AGENTS" || fail "AGENTS must mention NATS mTLS"


ok "NATS mTLS overlay + client TLS + secret mask + TTL≤60s"
echo "check-nats-mtls-secrets: PASS"
