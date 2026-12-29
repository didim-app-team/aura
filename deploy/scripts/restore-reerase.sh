#!/usr/bin/env bash
# After `aura_backup.py restore`: run the erasures of the erase log again before the product opens
# (deploy/docs/backup-restore.md «개인정보»). Safe to run again after a failure.
# Usage: bash deploy/scripts/restore-reerase.sh <git-sha|sha-short>
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
# shellcheck source=ghcr-pin-lib.sh
source "$ROOT/deploy/scripts/ghcr-pin-lib.sh"
NS="$AURA_NS"
JOB=aura-compliance-reerase
TIMEOUT="${REERASE_TIMEOUT_SECS:-21600}"
fail() { echo "FAIL: $*" >&2; exit 1; }
for c in kubectl python3; do command -v "$c" >/dev/null 2>&1 || fail "need $c"; done
[[ -n "${1:-}" ]] || fail "usage: $0 <git-sha|sha-short>"
IMAGE="$(ghcr_image aura-compliance-erase "$(normalize_image_tag "$1")")"

kubectl -n "$NS" get secret aura-erase-log >/dev/null 2>&1 || fail "Secret $NS/aura-erase-log is missing"
if bash "$ROOT/deploy/scripts/restore-gate.sh" 2>/dev/null; then
  fail "no restore waits for re-erasing"
fi

echo "== DDL =="
AURA_NS="$NS" bash "$ROOT/deploy/scripts/apply-control-ddl.sh"
AURA_NS="$NS" bash "$ROOT/deploy/scripts/apply-memory-ddl.sh"

echo "== worker identity =="
kubectl apply -f "$ROOT/deploy/k8s/mcp-input-secrets/rbac-compliance-erase.yaml"
MANIFEST="$(kubectl kustomize "$ROOT/deploy/k8s/compliance-erase" | kubectl create --dry-run=client -o json -f -)"
python3 -c '
import json, sys
d, out, s = json.JSONDecoder(), [], sys.stdin.read().strip()
while s:
    o, n = d.raw_decode(s)
    out += o.get("items", [o])
    s = s[n:].strip()
print(json.dumps(next(o for o in out if o["kind"] == "ServiceAccount")))' <<<"$MANIFEST" | kubectl apply -f -

echo "== $JOB ($IMAGE) =="
[[ -z "$(kubectl -n "$NS" get job "$JOB" --ignore-not-found -o jsonpath='{.status.active}')" ]] \
  || fail "job/$JOB is still running"
kubectl -n "$NS" delete job "$JOB" --ignore-not-found --wait=true >/dev/null
python3 -c '
import json, sys
name, image = sys.argv[1:]
d, out, s = json.JSONDecoder(), [], sys.stdin.read().strip()
while s:
    o, n = d.raw_decode(s)
    out += o.get("items", [o])
    s = s[n:].strip()
dep = next(o for o in out if o["kind"] == "Deployment")
tpl = dep["spec"]["template"]
labels = {"app.kubernetes.io/part-of": "aura", "app.kubernetes.io/name": name}
tpl["metadata"] = {"labels": labels}
tpl["spec"]["restartPolicy"] = "Never"
c = tpl["spec"]["containers"][0]
c["image"], c["args"] = image, ["--reerase"]
print(json.dumps({"apiVersion": "batch/v1", "kind": "Job",
  "metadata": {"name": name, "namespace": dep["metadata"]["namespace"], "labels": labels},
  "spec": {"backoffLimit": 0, "template": tpl}}))' "$JOB" "$IMAGE" <<<"$MANIFEST" | kubectl create -f -

end=$((SECONDS + TIMEOUT))
while :; do
  state="$(kubectl -n "$NS" get job "$JOB" -o jsonpath='{.status.succeeded}/{.status.failed}')"
  case "$state" in
    1/*) break ;;
    */1) kubectl -n "$NS" logs "job/$JOB" --tail=50 >&2 || true; fail "re-erasing did not finish; the product stays closed" ;;
  esac
  ((SECONDS < end)) || fail "re-erasing still runs after ${TIMEOUT}s; the product stays closed"
  sleep 5
done
kubectl -n "$NS" logs "job/$JOB" --tail=20 || true
bash "$ROOT/deploy/scripts/restore-gate.sh"
kubectl -n "$NS" delete job "$JOB" --ignore-not-found >/dev/null
echo "restore-reerase: PASS"
