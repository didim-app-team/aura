#!/usr/bin/env bash
# Make Fission use the current Package and Environment of each Function, then check that each one answers.
# Needed after either changes (deploy/docs/fission-poolmgr-leak-mitigation.md «Function 갱신»): the executor
# reacts only to a change of the Function itself. A run in progress on these Functions is cut off.
# Usage: refresh-functions.sh [function...]   (default: the six product Functions that exist)
set -euo pipefail

NS=default
AURA_NS="${AURA_NS:-aura}"
ROUTER_URL="${FISSION_ROUTER_URL:-http://router-internal.fission.svc:8889}"
PROBE_SECONDS="${PROBE_SECONDS:-120}"
fail() { echo "FAIL: $*" >&2; exit 1; }

fns=("$@")
if [[ $# == 0 ]]; then
  for f in aura-agent-invoke aura-agent-invoke-py aura-mcp-invoke aura-mcp-invoke-py aura-mcp-invoke-rpc aura-mcp-invoke-rpc-py; do
    if kubectl -n "$NS" get function.fission.io "$f" >/dev/null 2>&1; then fns+=("$f"); fi
  done
fi
[[ ${#fns[@]} -gt 0 ]] || fail "no Function to refresh"

get() { kubectl -n "$NS" get "$1.fission.io" "$2" -o "jsonpath=$3"; }

echo "== warm pools ready =="
# A Function refreshed while its pool is being replaced can land on a pod that is about to go.
envs="$(for f in "${fns[@]}"; do get function "$f" '{.spec.environment.name}{"\n"}'; done | sort -u)"
for env in $envs; do
  for _ in $(seq 30); do
    pool="$(kubectl -n "$NS" get deploy -l "environmentName=$env,executorType=poolmgr" -o name)"
    [[ -n "$pool" ]] && break
    sleep 2
  done
  [[ -n "$pool" ]] || fail "Environment $env has no warm pool"
  for d in $pool; do kubectl -n "$NS" rollout status "$d" --timeout=180s; done
done

echo "== refresh =="
for f in "${fns[@]}"; do
  pkg="$(get function "$f" '{.spec.package.packageref.name}')"
  rv="$(get package "$pkg" '{.metadata.resourceVersion}')"
  if [[ "$(get function "$f" '{.spec.package.packageref.resourceversion}')" == "$rv" ]]; then
    # Already the same: the patch would change nothing, so give the Package a new version first.
    kubectl -n "$NS" annotate package.fission.io "$pkg" "aura.refreshed-at=$(date -u +%Y%m%dT%H%M%S.%N)" --overwrite >/dev/null
    rv="$(get package "$pkg" '{.metadata.resourceVersion}')"
  fi
  kubectl -n "$NS" patch function.fission.io "$f" --type merge \
    -p "{\"spec\":{\"package\":{\"packageref\":{\"resourceversion\":\"$rv\"}}}}" >/dev/null
  echo "OK: $f → package $pkg@$rv"
done

echo "== every Function answers =="
# An empty request is refused before any work starts. An answer from the router itself (x-fission-component) does not count.
pod="aura-fn-probe-$$"
trap 'kubectl -n "$AURA_NS" delete pod "$pod" --ignore-not-found --wait=false >/dev/null 2>&1 || true' EXIT
kubectl -n "$AURA_NS" run "$pod" --restart=Never --image="${AURA_CURL_IMAGE:-curlimages/curl:8.5.0}" --command -- sleep 600 >/dev/null
kubectl -n "$AURA_NS" wait --for=condition=Ready "pod/$pod" --timeout=90s >/dev/null
kubectl -n "$AURA_NS" exec -i "$pod" -- env ROUTER_URL="$ROUTER_URL" PROBE_SECONDS="$PROBE_SECONDS" sh -s "${fns[@]}" <<'SH' \
  || fail "a Function does not answer. Do not restart the executor; see fission-poolmgr-leak-mitigation.md"
probe() {
  dir="$(mktemp -d)"; end=$(($(date +%s) + PROBE_SECONDS))
  while :; do
    : >"$dir/head"; : >"$dir/body"
    curl -sS -m 30 -D "$dir/head" -o "$dir/body" -H 'content-type: application/json' -d '{}' \
      "$ROUTER_URL/fission-function/$1" 2>"$dir/err" || true
    if ! grep -qi '^x-fission-component:' "$dir/head" && grep -Eq '"type": *"(agent|mcp)\.invoke\.' "$dir/body"; then
      echo "OK: $1 answers"; return 0
    fi
    [ "$(date +%s)" -lt "$end" ] || break
    sleep 3
  done
  echo "FAIL: $1: $(head -c 300 "$dir/body") $(head -c 200 "$dir/err")"; return 1
}
pids=""
for f in "$@"; do probe "$f" & pids="$pids $!"; done
rc=0
for p in $pids; do wait "$p" || rc=1; done
exit $rc
SH
echo "refresh-functions: PASS"
