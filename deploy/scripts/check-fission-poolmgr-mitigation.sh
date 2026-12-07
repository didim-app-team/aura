#!/usr/bin/env bash
# Static gate: Fission 1.27.0 poolmgr Untap-leak mitigation pins (not a root fix).
# Docs: deploy/docs/fission-poolmgr-leak-mitigation.md
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
fail() { echo "FAIL: $*" >&2; exit 1; }
ok() { echo "OK: $*"; }

DOC="$ROOT/deploy/docs/fission-poolmgr-leak-mitigation.md"
[[ -f "$DOC" ]] || fail "missing fission-poolmgr-leak-mitigation.md"
grep -Eq '3596|#3596' "$DOC" || fail "doc must cite Fission #3596"
grep -Eq 'concurrency:\s*2|concurrency.*2' "$DOC" || fail "doc must record concurrency 2"
grep -Eq 'requestsPerPod:\s*4|requestsPerPod.*4' "$DOC" || fail "doc must record requestsPerPod 4"
grep -Eq 'poolsize:\s*1|poolsize.*\*\*1\*\*|async Environment `poolsize` \| \*\*1\*\*' "$DOC" \
  || fail "doc must record async poolsize 1"
grep -Eq 'poolsize:\s*2|sync Environment `poolsize` \| \*\*2\*\*|sync.*poolsize.*2' "$DOC" \
  || fail "doc must record sync poolsize 2"

for envf in aura-nodejs-async.yaml aura-python-async.yaml; do
  grep -Eq '^[[:space:]]*poolsize:[[:space:]]*1[[:space:]]*$' \
    "$ROOT/deploy/k8s/runtime-envs/$envf" \
    || fail "$envf must set poolsize: 1"
done
for envf in aura-nodejs-sync.yaml aura-python-sync.yaml; do
  grep -Eq '^[[:space:]]*poolsize:[[:space:]]*2[[:space:]]*$' \
    "$ROOT/deploy/k8s/runtime-envs/$envf" \
    || fail "$envf must set poolsize: 2"
done

for fn in \
  agent-invoke/function.yaml \
  mcp-invoke/function.yaml \
  agent-invoke-py/function.yaml \
  mcp-invoke-py/function.yaml
do
  grep -Eq '^[[:space:]]*concurrency:[[:space:]]*2[[:space:]]*$' \
    "$ROOT/deploy/k8s/$fn" \
    || fail "$fn must set concurrency: 2"
  grep -Eq '^[[:space:]]*requestsPerPod:[[:space:]]*4[[:space:]]*$' \
    "$ROOT/deploy/k8s/$fn" \
    || fail "$fn must set requestsPerPod: 4"
done

grep -Eq '^[[:space:]]*concurrency:' \
  "$ROOT/deploy/k8s/mcp-invoke-rpc/function.yaml" \
  && fail "mcp-invoke-rpc must omit concurrency (default 1)"
grep -Eq '^[[:space:]]*concurrency:' \
  "$ROOT/deploy/k8s/mcp-invoke-rpc-py/function.yaml" \
  && fail "mcp-invoke-rpc-py must omit concurrency (default 1)"
grep -Eq '^[[:space:]]*requestsPerPod:' \
  "$ROOT/deploy/k8s/mcp-invoke-rpc/function.yaml" \
  && fail "mcp-invoke-rpc must omit requestsPerPod (default 1)"
grep -Eq '^[[:space:]]*requestsPerPod:' \
  "$ROOT/deploy/k8s/mcp-invoke-rpc-py/function.yaml" \
  && fail "mcp-invoke-rpc-py must omit requestsPerPod (default 1)"

ok "async concurrency=2 · requestsPerPod=4 · poolsize=1 · sync poolsize=2"
echo "check-fission-poolmgr-mitigation: PASS"
