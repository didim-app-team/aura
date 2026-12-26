#!/usr/bin/env bash
# Tool approval gate (deploy/docs/hitl-approval.md §10): wiring + unit tests. No cluster.
# End to end on one machine: smoke-hitl-approval-e2e.sh
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
cd "$ROOT"
fail() { echo "FAIL: $*" >&2; exit 1; }

grep -q control_tool_policies.sql deploy/scripts/apply-control-ddl.sh || fail "policy DDL is not applied"
grep -q "'interrupt'" deploy/sql/agent_checkpoints.sql || fail "checkpoint kind interrupt"
grep -q 'aura-hitl-signing' deploy/k8s/gateway/deployment.yaml || fail "Gateway has no signing key"
grep -q 'eval_job_required' services/gateway/src/eval_origin.rs || fail "eval Job origin check"
grep -q 'principal_reserved' services/auth/src/lib.rs || fail "aura-eval login reserved"
for f in agent-invoke agent-invoke-py mcp-invoke mcp-invoke-rpc mcp-invoke-py mcp-invoke-rpc-py; do
  grep -q 'name: aura-hitl$' "deploy/k8s/$f/function.yaml" || fail "$f does not mount ConfigMap aura-hitl"
done
if grep -rn 'aura-hitl-signing' deploy/k8s --include=*.yaml | grep -v '^deploy/k8s/gateway/'; then
  fail "only the Gateway may read the signing key"
fi
# A Function that mounts a missing ConfigMap does not start.
for f in $(grep -lE '^[^#]*kubectl apply .*invoke[a-z-]*/function\.yaml' deploy/scripts/apply-*.sh); do
  awk '/^[^#]*ensure-hitl-signing\.sh/ { ready = 1 }
       /^[^#]*kubectl apply .*invoke[a-z-]*\/function\.yaml/ && !ready { exit 1 }' "$f" \
    || fail "$f must run ensure-hitl-signing.sh before the Functions"
done
grep -q hitl-approval.js deploy/scripts/build-agent-invoke-archive.sh || fail "agent node archive"
grep -q hitl-approval.js deploy/scripts/build-mcp-invoke-archive.sh || fail "mcp node archive"
grep -q hitl_approval.py deploy/scripts/build-agent-invoke-python-archive.sh || fail "agent python archive"
grep -q hitl_approval.py deploy/scripts/build-mcp-invoke-python-archive.sh || fail "mcp python archive"
grep -q hitl-audit.js services/control/Dockerfile || fail "control-admin image has no audit consumer"

PY="${PYTHON:-$ROOT/.venv/bin/python}"
TMP="$(mktemp -d)"
trap 'rm -rf "$TMP"' EXIT
pids=() names=()
bg() { names+=("$1"); ( "${@:2}" ) >"$TMP/${#pids[@]}" 2>&1 & pids+=($!); }
pytest_in() { cd "$1" && "$PY" -m pytest -q -p no:cacheprovider "${@:2}"; }

for t in hitl/approval agent-invoke/nodejs/tool-gate mcp-invoke/nodejs/approval control/tool-policies control/hitl-audit; do
  bg "$t" node "services/$t.selftest.js"
done
bg gateway cargo test -q -p aura-gateway
bg control-resolve cargo test -q -p aura-control
if [[ -x "$PY" ]]; then
  bg python-shared pytest_in services/hitl
  bg python-agent pytest_in services/agent-invoke/python test_tool_gate.py
  bg python-mcp pytest_in services/mcp-invoke/python test_approval.py
else
  echo "SKIP: python tests — no $PY (python3 -m venv .venv && pip install -r requirements.txt)"
fi
rc=0
for i in "${!pids[@]}"; do
  if wait "${pids[$i]}"; then echo "OK: ${names[$i]}"; else rc=1; echo "FAIL: ${names[$i]}" >&2; cat "$TMP/$i" >&2; fi
done
[[ "$rc" == 0 ]] || exit 1
echo "check-hitl-approval: PASS"
