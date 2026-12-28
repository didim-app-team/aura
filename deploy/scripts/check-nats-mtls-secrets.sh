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
CERTS="$ROOT/deploy/scripts/nats-certs.sh"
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
[[ -f "$CERTS" ]] || fail "missing $CERTS"
[[ -f "$PATCH" ]] || fail "missing $PATCH"
[[ -f "$KUST" ]] || fail "missing $KUST"

# Server mTLS: verify true in conf
grep -Eq 'verify:[[:space:]]*true' "$CONF" || fail "nats.conf must set verify: true"
if grep -q '^allow_non_tls' "$CONF"; then fail "nats.conf must not accept plaintext (mixed.conf does)"; fi
grep -q '^allow_non_tls: true' "$ROOT/deploy/k8s/nats-mtls/mixed.conf" || fail "mixed.conf must accept plaintext"
grep -q 'ca_file' "$CONF" || fail "nats.conf must set ca_file"
grep -q 'cert_file' "$CONF" || fail "nats.conf must set cert_file"
grep -q 'key_file' "$CONF" || fail "nats.conf must set key_file"

# Certificates come from nats-certs.sh only: an applied Secret would replace the real ones.
if grep -rnE 'BEGIN .*PRIVATE KEY|^kind: Secret' "$ROOT/deploy/k8s/nats-mtls" "$ROOT/deploy/k8s/nats-mtls-mixed" "$ROOT/deploy/k8s/nats-client-tls"; then
  fail "NATS TLS manifests must not carry a Secret or key"
fi
for k in ca.pem server-cert.pem server-key.pem; do grep -q -- "$k" "$CERTS" || fail "nats-certs.sh must write $k"; done

# Patch mounts conf + certs; kustomize includes base
grep -q 'aura-nats-mtls-conf' "$PATCH" || fail "patch must mount aura-nats-mtls-conf"
grep -q 'secretName: aura-nats-mtls' "$PATCH" || fail "patch must mount aura-nats-mtls secret"
grep -q '  - ../base$' "$KUST" || fail "kustomization must include ../base"

# Every workload that connects to NATS gets its own optional certificate, under a name nats-certs.sh knows
for d in "$ROOT"/deploy/k8s/*/; do
  n="$(basename "$d")"
  grep -qs 'name: NATS_URL' "$d"*.yaml || continue
  grep -qs '../nats-client-tls/' "$d/kustomization.yaml" || fail "$n connects to NATS without the nats-client-tls component"
done
grep -q '../nats-client-tls/environment' "$ROOT/deploy/k8s/runtime-envs/kustomization.yaml" || fail "runtime-envs must use nats-client-tls/environment"
if command -v kubectl >/dev/null; then
  names=" $(bash "$CERTS" names | tr '\n' ' ') "
  for v in base nats-mtls nats-mtls-mixed; do
    out="$(kubectl kustomize "$ROOT/deploy/k8s/$v")" || fail "$v does not render"
    grep -q 'type: ClusterIP' <<<"$out" || fail "$v: Service nats must be ClusterIP"
    if grep -qE 'nodePort|NodePort|LoadBalancer|hostPort|hostNetwork|externalIPs' <<<"$out"; then fail "$v must not open NATS outside the cluster"; fi
  done
  grep -q '/etc/nats/conf/mixed.conf' <<<"$(kubectl kustomize "$ROOT/deploy/k8s/nats-mtls-mixed")" || fail "nats-mtls-mixed must use mixed.conf"
  for k in "$ROOT"/deploy/k8s/*/kustomization.yaml; do
    grep -q '../nats-client-tls/' "$k" || continue
    out="$(kubectl kustomize "$(dirname "$k")")" || fail "$k does not render"
    used="$(grep -oE 'nats-tls\.[A-Za-z-]+' <<<"$out" | sort -u)"
    (( $(wc -l <<<"$used") == 1 )) && [[ "$names" == *" ${used#nats-tls.} "* ]] || fail "$k: unknown certificate name: $used"
  done
fi

# Client helpers: same env names everywhere, and no service connects around them
for v in NATS_TLS_CA_FILE NATS_TLS_CERT_FILE NATS_TLS_KEY_FILE; do
  for f in "$TLS_JS" "$TLS_PY" "$TLS_RS" "$DOC"; do grep -q "$v" "$f" || fail "$f must name $v"; done
done
node "$ROOT/services/nats-tls/nats-tls.selftest.js" || fail "nats-tls selftest"
if grep -rnE 'async_nats::connect\(|ConnectOptions::' --include='*.rs' "$ROOT/services" "$ROOT/crates" \
  | grep -vE 'crates/aura-nats/|/tests/'; then  # tests start their own local server
  fail "Rust services must use aura_nats::connect_from_env"
fi
for f in agent-invoke/nodejs/nats-deps.js mcp-invoke/nodejs/handler.js control/admin-entrypoint.js; do
  grep -q 'natsOptions()' "$ROOT/services/$f" || fail "$f must pass natsOptions()"
done
for f in agent-invoke mcp-invoke; do
  grep -q 'connect_nats(' "$ROOT/services/$f/python/nats_deps.py" || fail "$f python must use connect_nats"
  grep -q 'nats-tls.js' "$ROOT/deploy/scripts/build-$f-archive.sh" || fail "$f archive must ship nats-tls.js"
  grep -q 'nats_tls.py' "$ROOT/deploy/scripts/build-$f-python-archive.sh" || fail "$f python archive must ship nats_tls.py"
done
grep -q 'nats-tls.js' "$ROOT/services/control/Dockerfile" || fail "control-admin image must ship nats-tls.js"

# Mask + cache
grep -q 'pub fn mask_secrets' "$MASK" || fail "aura-otel must export mask_secrets"
grep -Eq 'authorization|api_key|token' "$MASK" || fail "mask must cover auth/token keys"
grep -q 'Math.min(.*60000)' "$CACHE" || fail "secret cache TTL max must be 60s"
grep -q 'applySecretsRotated' "$CACHE" || fail "select-inputs must apply secrets.rotated"
grep -q 'aura.events.control.secrets.rotated' "$ROOT/services/control/secrets-rotated.js" || fail "control must publish secrets.rotated"
grep -q 'secrets-rotated.js' "$ROOT/services/control/Dockerfile" || fail "control-admin image must ship secrets-rotated.js"
node "$ROOT/services/secrets-resolver/select-inputs.selftest.js" || fail "select-inputs selftest"
node "$ROOT/services/control/secrets-rotated.selftest.js" || fail "secrets-rotated selftest"

# Docs
grep -Eqi 'Non-goals' "$DOC" || fail "doc must state Non-goals"
grep -q 'verify: true\|verify:    true\|mTLS' "$DOC" || fail "doc must require mTLS verify"
grep -q 'aura.events.control.secrets.rotated' "$DOC" || fail "doc must name rotate subject"
if grep -q '미구현' "$DOC"; then fail "doc must not say rotate invalidate is unimplemented"; fi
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
