#!/usr/bin/env bash
# Apply deploy/k8s/runtime-envs, then refresh the Functions of every Environment that really changed.
# Changing an Environment replaces its pods, and a Function can stay stuck on the old ones
# (deploy/docs/fission-poolmgr-leak-mitigation.md «Function 갱신»).
# apply-product.sh does not need this: it refreshes every Function after its Packages.
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
NS=default

generations() { # <kind> <jsonpath of the key>: "key generation" per line
  kubectl -n "$NS" get "$1" -o "jsonpath={range .items[*]}{$2} {.metadata.generation}{\"\\n\"}{end}" "${@:3}"
}
of() { awk -v k="$1" '$1 == k {print $2}' <<<"$2"; }
envs() { generations environment.fission.io .metadata.name; }
pools() { generations deploy .metadata.labels.environmentName -l executorType=poolmgr; }

# The Environments send external HTTPS to the proxy: it must be up first.
kubectl -n aura rollout status deploy/aura-egress-proxy --timeout=180s
envs_before="$(envs)"; pools_before="$(pools)"
kubectl apply -k "$ROOT/deploy/k8s/runtime-envs"

changed=""
while read -r env gen; do
  [[ -n "$env" && "$(of "$env" "$envs_before")" != "$gen" ]] && changed+="$env "
done <<<"$(envs)"
[[ -n "$changed" ]] || { echo "apply-runtime-envs: PASS (no Environment changed)"; exit 0; }
echo "changed: $changed"
trap 'echo "The Environments are applied. If this stopped early, run: bash deploy/scripts/refresh-functions.sh" >&2' ERR

# The executor updates the pool a moment later; "rollout status" before that would look at the old one.
for env in $changed; do
  for _ in $(seq 60); do
    [[ "$(of "$env" "$(pools)")" != "$(of "$env" "$pools_before")" ]] && continue 2
    sleep 2
  done
  echo "FAIL: the executor did not update the pool of $env" >&2
  false
done

fns="$(kubectl -n "$NS" get function.fission.io -l app.kubernetes.io/part-of=aura \
  -o 'jsonpath={range .items[*]}{.metadata.name} {.spec.environment.name}{"\n"}{end}' \
  | awk -v envs=" $changed" 'index(envs, " " $2 " ") {print $1}')"
[[ -n "$fns" ]] || { echo "apply-runtime-envs: PASS (no Function uses them yet)"; exit 0; }
# shellcheck disable=SC2086
bash "$ROOT/deploy/scripts/refresh-functions.sh" $fns
echo "apply-runtime-envs: PASS"
