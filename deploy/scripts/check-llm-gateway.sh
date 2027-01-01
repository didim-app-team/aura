#!/usr/bin/env bash
# M3 static gate: LLM Gateway min + Function egress-only-via-gateway (ARCHITECTURE §9.4).
# Exit 0 on PASS. Non-goals: live provider keys · Fallback/billing dashboard · NATS mTLS · F1.
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
DOC="$ROOT/deploy/docs/llm-gateway.md"
DESIGN="$ROOT/services/llm-gateway/DESIGN.md"
CLIENT_JS="$ROOT/services/llm-gateway/clients/client.js"
CLIENT_PY="$ROOT/services/llm-gateway/clients/client.py"
CLIENT_JS_TEST="$ROOT/services/llm-gateway/clients/client.selftest.js"
CLIENT_PY_TEST="$ROOT/services/llm-gateway/clients/test_client.py"
RS_LIB="$ROOT/services/llm-gateway/src/lib.rs"
RS_MAIN="$ROOT/services/llm-gateway/src/main.rs"
RS_DF="$ROOT/services/llm-gateway/Dockerfile"
DEP="$ROOT/deploy/k8s/llm-gateway/deployment.yaml"
CM="$ROOT/deploy/k8s/llm-gateway/providers-configmap.yaml"
SVC="$ROOT/deploy/k8s/llm-gateway/service.yaml"
KUST="$ROOT/deploy/k8s/llm-gateway/kustomization.yaml"
ARCH="$ROOT/ARCHITECTURE.md"
ROADMAP="$ROOT/ROADMAP.md"
SETUP="$ROOT/deploy/SETUP.md"
AGENTS="$ROOT/AGENTS.md"
EGRESS_DOC="$ROOT/deploy/docs/egress-block-verify.md"
NP="$ROOT/deploy/k8s/sandbox-egress/networkpolicy-sandbox-egress.yaml"

fail() { echo "FAIL: $*" >&2; exit 1; }
ok() { echo "OK: $*"; }

[[ -f "$DOC" ]] || fail "missing $DOC"
[[ -f "$DESIGN" ]] || fail "missing $DESIGN"
[[ -f "$CLIENT_JS" ]] || fail "missing $CLIENT_JS"
[[ -f "$CLIENT_PY" ]] || fail "missing $CLIENT_PY"
[[ -f "$CLIENT_JS_TEST" ]] || fail "missing $CLIENT_JS_TEST"
[[ -f "$CLIENT_PY_TEST" ]] || fail "missing $CLIENT_PY_TEST"
[[ -f "$RS_LIB" ]] || fail "missing Rust lib"
[[ -f "$RS_MAIN" ]] || fail "missing Rust main"
[[ -f "$RS_DF" ]] || fail "missing llm-gateway Dockerfile"
[[ -f "$DEP" ]] || fail "missing $DEP"
[[ -f "$CM" ]] || fail "missing $CM"
[[ -f "$SVC" ]] || fail "missing $SVC"
[[ -f "$KUST" ]] || fail "missing $KUST"

grep -q 'assertFunctionLlmEgress\|provider_direct_forbidden' "$CLIENT_JS" \
  || fail "client.js must assertFunctionLlmEgress / provider_direct_forbidden"
grep -q 'api.openai.com' "$CLIENT_JS" || fail "client.js must blocklist api.openai.com"
grep -q 'aura-llm-gateway' "$CLIENT_JS" || fail "client.js must allow aura-llm-gateway"
grep -q 'createLlmGatewayClient' "$CLIENT_JS" || fail "client.js must export createLlmGatewayClient"
grep -q 'await fetch(' "$CLIENT_JS" || fail "client.js default transport must await fetch (async)"
grep -q 'assert_function_llm_egress\|provider_direct_forbidden' "$CLIENT_PY" \
  || fail "client.py must assert_function_llm_egress / provider_direct_forbidden"
grep -q 'api.openai.com' "$CLIENT_PY" || fail "client.py must blocklist api.openai.com"
grep -q 'aura-llm-gateway' "$CLIENT_PY" || fail "client.py must allow aura-llm-gateway"
grep -q 'create_llm_gateway_client' "$CLIENT_PY" || fail "client.py must export create_llm_gateway_client"
grep -q 'httpx.AsyncClient' "$CLIENT_PY" || fail "client.py default transport must use httpx.AsyncClient"
if grep -q 'urllib.request.urlopen\|urllib.request.Request' "$CLIENT_PY"; then
  fail "client.py must not use sync urllib.request on default transport"
fi
(node "$CLIENT_JS_TEST") || fail "client.js selftest failed"
(node "$ROOT/services/llm-gateway/clients/client-stream.selftest.js") || fail "client-stream selftest failed"
PYTEST_PY=python3
[[ -x "$ROOT/.venv/bin/python" ]] && PYTEST_PY="$ROOT/.venv/bin/python"
(cd "$ROOT" && "$PYTEST_PY" -m pytest "$CLIENT_PY_TEST" -q) || fail "client.py pytest failed"

grep -Eq 'chat_completions|ChatProvider' "$RS_LIB" || fail "Rust must implement chat completions"
grep -Eqi 'rate|429|rate_limited|LlmRateLimiter' "$RS_LIB" || fail "Rust must rate-limit tenants"
grep -Eqi 'cost_usd|BillingStore|UsageEntry' "$RS_LIB" || fail "Rust must log usage/cost"
grep -Eqi 'Fallback|fallback_used|all_providers_failed' "$RS_LIB" \
  || fail "Rust must implement provider Fallback"
grep -q '/v1/chat/completions' "$RS_MAIN" || fail "Rust main must expose chat completions"
grep -q '/v1/embeddings' "$RS_MAIN" || fail "Rust main must expose embeddings"
[[ "$(grep -c 'Some(&st.circuit)' "$RS_MAIN")" == 2 ]] \
  || fail "Rust main must pass the circuit breaker to both chat paths"
grep -q '/v1/billing/usage' "$RS_MAIN" || fail "Rust main must expose billing usage"

grep -Eqi 'Non-goals' "$DOC" || fail "doc must state Non-goals"
grep -Eqi 'Function|Egress|Gateway만|gateway만' "$DOC" || fail "doc must lock Function→Gateway-only egress"
grep -q '/v1/chat/completions' "$DOC" || fail "doc must name /v1/chat/completions"
grep -q 'aura-llm-gateway' "$DOC" || fail "doc must name aura-llm-gateway"
grep -q 'llm-gateway.md' "$DESIGN" || fail "DESIGN must link llm-gateway.md"
grep -Eq 'Rust|rs/' "$DESIGN" || fail "DESIGN must name Rust image"

grep -q 'app: aura-llm-gateway' "$DEP" || fail "Deployment must label app: aura-llm-gateway"
grep -Eq 'replicas:[[:space:]]*[1-9]' "$DEP" \
  || fail "Deployment replicas must be ≥ 1 (lab; prod target ≥2)"
grep -q 'aura-llm-gateway' "$SVC" || fail "Service must be aura-llm-gateway"
grep -Eq 'image: ghcr.io/.*/aura-llm-gateway:sha-*' "$DEP" || fail "llm-gateway image must be ghcr.io/.../aura-llm-gateway:sha-**"
grep -q 'aura-llm-gateway-providers' "$DEP" || fail "Deployment must mount provider ConfigMap"
grep -q 'AURA_LLM_PROVIDERS_FILE' "$DEP" || fail "Deployment must set AURA_LLM_PROVIDERS_FILE"
grep -q 'providers-configmap.yaml' "$KUST" || fail "kustomization must include providers ConfigMap"
grep -q '"model": "gemma-4-12b-it"' "$CM" || fail "provider ConfigMap default model must be gemma-4-12b-it"
grep -q '"kind": "vllm"' "$CM" || fail "provider ConfigMap default kind must be vllm"
grep -q '"embeddings"' "$CM" || fail "provider ConfigMap must include embeddings block"
grep -q 'BAAI/bge-m3' "$CM" || fail "provider ConfigMap embeddings model must be the active pin BAAI/bge-m3"
grep -q '/v1/embeddings' "$DOC" || fail "doc must name /v1/embeddings"
grep -q 'embeddings' "$DESIGN" || fail "DESIGN must mention embeddings"
for kind in stub ollama openai vllm sglang nopsy; do
  grep -q "$kind" "$CM" || fail "ConfigMap must allow kind $kind"
  grep -q "$kind" "$DESIGN" || fail "DESIGN must name kind $kind"
done
grep -q '8000' "$DESIGN" || fail "DESIGN must name vllm port 8000"
grep -q '30000' "$DESIGN" || fail "DESIGN must name sglang port 30000"
grep -q 'dev.orbstack.icon=' "$RS_DF" || fail "llm-gateway image must set dev.orbstack.icon"
grep -q 'aura-llm-gateway' "$RS_DF" || fail "Dockerfile must build aura-llm-gateway"
if grep -Eq 'node -e|node:22-alpine' "$DEP"; then
  fail "llm-gateway must not use node:22-alpine / node -e stub"
fi
grep -Eq 'aura/llm-gateway:local' "$DESIGN" || fail "DESIGN must name baked aura/llm-gateway image"
if grep -Eqi 'MessageQueueTrigger|kind:[[:space:]]*ScaledObject' "$DEP" "$SVC" "$KUST"; then
  fail "llm-gateway must not use MQT/ScaledObject"
fi

grep -Eq 'llm-gateway\.md|services/llm-gateway' "$ARCH" \
  || fail "ARCHITECTURE must link llm-gateway"
grep -Eq '\[x\].*LLM Gateway|\[x\].*llm-gateway' "$ROADMAP" \
  || fail "ROADMAP LLM Gateway checkbox must be [x]"
grep -q 'check-llm-gateway' "$SETUP" || fail "SETUP must name check-llm-gateway.sh"
grep -q 'llm-gateway' "$AGENTS" || fail "AGENTS must mention llm-gateway"

[[ -f "$NP" ]] || fail "missing sandbox NP"
grep -q 'aura-llm-gateway' "$NP" || fail "sandbox NP must allow aura-llm-gateway"
grep -Eqi 'llm-gateway|LLM Gateway' "$EGRESS_DOC" || fail "egress doc must reference LLM Gateway"

(cd "$ROOT" && cargo test -p aura-llm-gateway --quiet) || fail "cargo test -p aura-llm-gateway failed"

ok "llm-gateway client.js/py async egress + Rust RL/circuit + Deployment (lab≥1)"
echo "check-llm-gateway: PASS"
