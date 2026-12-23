#!/usr/bin/env bash
# Tool approval key + settings (hitl-approval.md §5 · §8). Idempotent; never prints the private key.
#   Secret    aura/aura-hitl-signing   Ed25519 private key — the Gateway only
#   ConfigMap default/aura-hitl        AURA_HITL_ENFORCE · AURA_HITL_PUBLIC_KEYS — agent/mcp Functions
# Run BEFORE the Functions are applied: they mount the ConfigMap and do not specialize without it.
# An existing AURA_HITL_ENFORCE and older public keys (rotation) are kept.
set -euo pipefail
NS="${AURA_NS:-aura}"
FN_NS="${AURA_FUNCTION_NS:-default}"
for c in kubectl openssl base64; do command -v "$c" >/dev/null || { echo "FAIL: need $c" >&2; exit 1; }; done

TMP="$(mktemp -d)"
trap 'rm -rf "$TMP"' EXIT

# --ignore-not-found: only "not there" may lead to a new key, never an API error.
if [[ -z "$(kubectl -n "$NS" get secret aura-hitl-signing --ignore-not-found -o name)" ]]; then
  openssl genpkey -algorithm ed25519 -out "$TMP/key.pem" 2>/dev/null
  kubectl -n "$NS" create secret generic aura-hitl-signing --from-file=AURA_HITL_SIGNING_KEY="$TMP/key.pem" >/dev/null
  echo "OK: created Secret $NS/aura-hitl-signing — a Gateway already running needs: kubectl -n $NS rollout restart deploy/aura-gateway"
fi
kubectl -n "$NS" get secret aura-hitl-signing -o jsonpath='{.data.AURA_HITL_SIGNING_KEY}' | base64 -d >"$TMP/key.pem"
# The last 32 bytes of the DER form are the raw key.
PUBLIC="$(openssl pkey -in "$TMP/key.pem" -pubout -outform DER | tail -c 32 | base64 | tr -d '\n')"
[[ "${#PUBLIC}" == 44 ]] || { echo "FAIL: aura-hitl-signing holds no Ed25519 key" >&2; exit 1; }

read_cm() { kubectl -n "$FN_NS" get configmap aura-hitl --ignore-not-found -o jsonpath="{.data.$1}"; }
MODE="$(read_cm AURA_HITL_ENFORCE)"
KEYS="$(read_cm AURA_HITL_PUBLIC_KEYS)"
[[ ",$KEYS," == *",$PUBLIC,"* ]] || KEYS="$PUBLIC${KEYS:+,$KEYS}"
kubectl -n "$FN_NS" create configmap aura-hitl --dry-run=client -o yaml \
  --from-literal=AURA_HITL_ENFORCE="${MODE:-off}" --from-literal=AURA_HITL_PUBLIC_KEYS="$KEYS" \
  | kubectl apply -f - >/dev/null
echo "OK: ConfigMap $FN_NS/aura-hitl (AURA_HITL_ENFORCE=${MODE:-off})"
