#!/usr/bin/env bash
# Login token key (chat-authn-edge.md). Idempotent; never prints the key.
#   Secret aura/aura-hmac   AURA_HMAC_SECRET — aura-auth signs; control-admin and the Gateway verify
# An existing key is kept. Run BEFORE the three Deployments are applied: they do not start without it.
# A Deployment that still carries the value inline is switched here, all three in one go: `kubectl apply`
# cannot do it when the value came from a patch (value + valueFrom → rejected). Switching restarts
# the pods and everybody has to log in again.
set -euo pipefail
NS="${AURA_NS:-aura}"
for c in kubectl openssl; do command -v "$c" >/dev/null || { echo "FAIL: need $c" >&2; exit 1; }; done

TMP="$(mktemp -d)"
trap 'rm -rf "$TMP"' EXIT

# --ignore-not-found: only "not there" may lead to a new key, never an API error.
FOUND="$(kubectl -n "$NS" get secret aura-hmac --ignore-not-found -o name)"
if [[ -z "$FOUND" ]]; then
  openssl rand -hex 32 | tr -d '\n' >"$TMP/key"
  kubectl -n "$NS" create secret generic aura-hmac --from-file=AURA_HMAC_SECRET="$TMP/key" >/dev/null
  echo "OK: created Secret $NS/aura-hmac"
fi

SWITCH=()
for row in aura-auth:auth aura-control-admin:control-admin aura-gateway:gateway; do
  name="${row%%:*}"
  [[ -n "$(kubectl -n "$NS" get deploy "$name" --ignore-not-found -o name)" ]] || continue
  ref="$(kubectl -n "$NS" get deploy "$name" -o \
    jsonpath='{.spec.template.spec.containers[0].env[?(@.name=="AURA_HMAC_SECRET")].valueFrom.secretKeyRef.name}')"
  [[ "$ref" == aura-hmac ]] || SWITCH+=("$row")
done
patch_env() { # name container extra-args…
  local name="$1" container="$2"
  shift 2
  # value:null removes the inline value; without it the API sees value + valueFrom.
  kubectl -n "$NS" patch deploy "$name" --type strategic "$@" -p '{"spec":{"template":{"spec":{"containers":[{"name":"'"$container"'","env":[{"name":"AURA_HMAC_SECRET","value":null,"valueFrom":{"secretKeyRef":{"name":"aura-hmac","key":"AURA_HMAC_SECRET"}}}]}]}}}}' >/dev/null
}
# Ask the API about all of them first: a half-done switch leaves logins that work in only some services.
for row in ${SWITCH[@]+"${SWITCH[@]}"}; do patch_env "${row%%:*}" "${row#*:}" --dry-run=server; done
for row in ${SWITCH[@]+"${SWITCH[@]}"}; do
  patch_env "${row%%:*}" "${row#*:}"
  echo "OK: ${row%%:*} reads Secret $NS/aura-hmac (restarting)"
done
echo "OK: login token key"
