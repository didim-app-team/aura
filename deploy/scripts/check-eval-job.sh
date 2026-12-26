#!/usr/bin/env bash
# DeepEval Job wiring (agent-observability-phoenix.md §7). No cluster.
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
fail() { echo "FAIL: $*" >&2; exit 1; }
[[ -f "$ROOT/services/eval-job/runner.py" ]] || fail "missing runner"
[[ -f "$ROOT/services/eval-job/Dockerfile" ]] || fail "missing Dockerfile"
grep -q 'aura-eval' "$ROOT/services/eval-job/runner.py" || fail "eval principal"
grep -q 'aura-eval-job' "$ROOT/deploy/k8s/eval-job/serviceaccount.yaml" || fail "job SA"
grep -q 'namespace: aura' "$ROOT/deploy/k8s/eval-job/serviceaccount.yaml" || fail "job ns"
PY="${PYTHON:-$ROOT/.venv/bin/python}"
"$PY" -m pytest -q -p no:cacheprovider "$ROOT/services/eval-job"
echo "check-eval-job: PASS"
