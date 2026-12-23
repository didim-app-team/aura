#!/usr/bin/env bash
# Phoenix UI keys (agent-observability-phoenix.md §6). Idempotent; never prints a value. Existing keys are kept.
#   Secret aura/aura-phoenix   PHOENIX_SECRET (JWT signing) · PHOENIX_DEFAULT_ADMIN_INITIAL_PASSWORD (first admin login)
# Read the initial password once: kubectl -n aura get secret aura-phoenix -o jsonpath='{.data.PHOENIX_DEFAULT_ADMIN_INITIAL_PASSWORD}' | base64 -d
set -euo pipefail
NS="${AURA_NS:-aura}"
for c in kubectl openssl; do command -v "$c" >/dev/null || { echo "FAIL: need $c" >&2; exit 1; }; done
TMP="$(mktemp -d)"
trap 'rm -rf "$TMP"' EXIT

# --ignore-not-found: only "not there" may lead to new keys, never an API error.
if [[ -z "$(kubectl -n "$NS" get secret aura-phoenix --ignore-not-found -o name)" ]]; then
  # Phoenix wants ≥32 chars with a digit and a lowercase letter.
  printf 'a1%s' "$(openssl rand -hex 32)" >"$TMP/secret"
  printf 'Aa1!%s' "$(openssl rand -hex 12)" >"$TMP/password"
  kubectl -n "$NS" create secret generic aura-phoenix \
    --from-file=PHOENIX_SECRET="$TMP/secret" \
    --from-file=PHOENIX_DEFAULT_ADMIN_INITIAL_PASSWORD="$TMP/password" >/dev/null
  echo "OK: created Secret $NS/aura-phoenix"
fi
echo "OK: phoenix keys"
