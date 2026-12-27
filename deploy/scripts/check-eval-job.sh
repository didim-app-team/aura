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
grep -q 'x-aura-eval-job-token' "$ROOT/services/eval-job/runner.py" || fail "job token header"
grep -q 'tokenreviews' "$ROOT/deploy/k8s/gateway/rbac-tokenreview.yaml" || fail "gateway TokenReview RBAC"
grep -q 'jobs' "$ROOT/deploy/k8s/control-admin/rbac-eval-jobs.yaml" || fail "control-admin Job RBAC"
# CI installs pytest on python3 and does not create .venv.
PY="${PYTHON:-$ROOT/.venv/bin/python}"
[[ -x "$PY" ]] || PY="$(command -v python3)"
"$PY" -m pytest -q -p no:cacheprovider "$ROOT/services/eval-job"
node "$ROOT/services/control/evaluations.selftest.js"
echo "check-eval-job: PASS"
