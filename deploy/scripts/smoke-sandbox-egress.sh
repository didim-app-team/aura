#!/usr/bin/env bash
# Lab: do the egress policies really allow and block, on this cluster's CNI?
# Works in its own throwaway namespace with one pod shaped like a Function pod; `default` is not touched.
# Every destination is tried without the policies first: "blocked" only counts if it was reachable before.
# Usage: smoke-sandbox-egress.sh
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
NS="aura-egress-smoke-$$"
fail() { echo "FAIL: $*" >&2; exit 1; }
trap 'kubectl delete ns "$NS" --wait=false >/dev/null 2>&1 || true' EXIT

ALLOW=(
  nats.aura.svc.cluster.local:4222
  aura-llm-gateway.aura.svc.cluster.local:8080
  aura-control-resolve.aura.svc.cluster.local:8080
  aura-egress-proxy.aura.svc.cluster.local:3128
  rustfs.aura.svc.cluster.local:9000
  storagesvc.fission.svc.cluster.local:80
  didimrag-engine.didimrag.svc.cluster.local:48082
  sql-mcp.sql-mcp.svc.cluster.local:8080
  kubernetes.default.svc.cluster.local:443
  slack.com:443
)
DENY=(
  aura-pg-rw.aura.svc.cluster.local:5432
  aura-pg-pooler.aura.svc.cluster.local:5432
  aura-control-admin.aura.svc.cluster.local:8080
  aura-gateway.aura.svc.cluster.local:8080
  nats.aura.svc.cluster.local:8222
  router-internal.fission.svc.cluster.local:8889
  didimrag-db.didimrag.svc.cluster.local:5432
  example.com:80
)

kubectl create ns "$NS" >/dev/null
# The Function container of aura-nodejs-async, with a sleep instead of the server.
kubectl kustomize "$ROOT/deploy/k8s/runtime-envs" \
  | python3 -c '
import json, sys
import yaml
env = next(d for d in yaml.safe_load_all(sys.stdin) if d["metadata"]["name"] == "aura-nodejs-async")
rt = env["spec"]["runtime"]
c = rt.get("container") or rt["podspec"]["containers"][0]  # Fission takes either
c.pop("volumeMounts", None)
c.update(image=env["spec"]["runtime"]["image"], command=["sleep", "600"], imagePullPolicy="IfNotPresent")
print(json.dumps({"apiVersion": "v1", "kind": "Pod", "metadata": {"name": "probe"},
                  "spec": {"automountServiceAccountToken": False, "terminationGracePeriodSeconds": 0, "containers": [c]}}))
' | kubectl -n "$NS" apply -f - >/dev/null
kubectl -n "$NS" wait --for=condition=Ready pod/probe --timeout=90s >/dev/null

probe() { # prints "<dest> open|closed" for each argument, all at once
  kubectl -n "$NS" exec probe -- node -e '
const net = require("net");
Promise.all(process.argv.slice(1).map((d) => new Promise((done) => {
  const i = d.lastIndexOf(":");
  const s = net.connect({ host: d.slice(0, i), port: Number(d.slice(i + 1)) });
  const end = (r) => { s.destroy(); done(`${d} ${r}`); };
  s.setTimeout(4000, () => end("closed"));
  s.on("connect", () => end("open")).on("error", () => end("closed"));
}))).then((r) => { console.log(r.join("\n")); process.exit(0); });
' "$@"
}

echo "== without policies: all reachable? =="
before="$(probe "${ALLOW[@]}" "${DENY[@]}")"
grep ' closed' <<<"$before" && fail "not reachable even without policies, so this run proves nothing about it"

echo "== with policies =="
bash "$ROOT/deploy/scripts/apply-sandbox-egress.sh" --print | python3 -c '
import sys
import yaml
docs = [d for d in yaml.safe_load_all(sys.stdin) if d and d["kind"] == "NetworkPolicy"]
for d in docs:
    d["metadata"]["namespace"] = sys.argv[1]
print(yaml.safe_dump_all(docs))
' "$NS" | kubectl apply -f - >/dev/null

# The CNI needs a moment: wait until the first blocked destination closes.
for _ in $(seq 15); do
  [[ "$(probe "${DENY[0]}")" == *closed ]] && break
  sleep 1
done
after="$(probe "${ALLOW[@]}" "${DENY[@]}")"
bad=0
for d in "${ALLOW[@]}"; do grep -qxF "$d open" <<<"$after" && echo "OK   open    $d" || { echo "BAD  closed  $d"; bad=1; }; done
for d in "${DENY[@]}"; do grep -qxF "$d closed" <<<"$after" && echo "OK   closed  $d" || { echo "BAD  open    $d"; bad=1; }; done
[[ "$bad" == 0 ]] || fail "policies do not do what they say"

echo "== container privileges =="
privs="$(kubectl -n "$NS" exec probe -- sh -c 'id -u; grep -E "^(CapEff|NoNewPrivs|Seccomp):" /proc/self/status' | xargs)"
echo "$privs"
[[ "$privs" == "65532 CapEff: 0000000000000000 NoNewPrivs: 1 Seccomp: 2" ]] || fail "container still has privileges"
echo "smoke-sandbox-egress: PASS"
