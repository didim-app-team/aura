#!/usr/bin/env bash
# Lab: registered external addresses through aura-egress-proxy, end to end (egress-registration.md).
# Own throwaway namespace with its own Postgres: the live database and `default` are not touched.
# Proves: RLS lets the proxy read every tenant's active rows and nothing else, the list follows
# register/retire, and unmodified Node/Python code in the Function images goes through the proxy.
# Usage: smoke-egress-proxy.sh                     image of the deployed aura-egress-proxy
#        EGRESS_PROXY_BIN=<path> smoke-…           a local release build instead
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
NS="aura-egress-proxy-smoke-$$"
fail() { echo "FAIL: $*" >&2; exit 1; }
trap 'kubectl delete ns "$NS" --wait=false >/dev/null 2>&1 || true' EXIT
BIN="${EGRESS_PROXY_BIN:-}"
if [[ -n "$BIN" ]]; then
  [[ -x "$BIN" ]] || fail "not executable: $BIN"
  IMAGE=ubuntu:24.04
else
  IMAGE="$(kubectl -n aura get deploy aura-egress-proxy -o jsonpath='{.spec.template.spec.containers[0].image}')"
fi

kubectl create ns "$NS" >/dev/null
kubectl kustomize "$ROOT/deploy/k8s/runtime-envs" | python3 -c '
import json, sys
import yaml
ns, image, local = sys.argv[1], sys.argv[2], sys.argv[3] == "local"
pods = []
def pod(name, containers, labels=None):
    pods.append({"apiVersion": "v1", "kind": "Pod", "metadata": {"name": name, "labels": labels or {"app": name}},
                 "spec": {"automountServiceAccountToken": False, "terminationGracePeriodSeconds": 0,
                          "imagePullSecrets": [{"name": "ghcr-pull"}], "containers": containers}})
def service(name, app, port):
    pods.append({"apiVersion": "v1", "kind": "Service", "metadata": {"name": name},
                 "spec": {"selector": {"app": app}, "ports": [{"port": port}]}})
# The Function containers exactly as the Environments define them, pointed at this proxy.
for env in yaml.safe_load_all(sys.stdin):
    name = env["metadata"]["name"]
    if not name.endswith("-async"):
        continue
    rt = env["spec"]["runtime"]
    c = rt.get("container") or rt["podspec"]["containers"][0]  # Fission takes either
    c.pop("volumeMounts", None)
    for e in c["env"]:
        if e["name"] == "HTTPS_PROXY":
            e["value"] = e["value"].replace(".aura.svc", f".{ns}.svc")
    c.update(image=env["spec"]["runtime"]["image"], command=["sleep", "600"], imagePullPolicy="IfNotPresent")
    pod(name, [c])
pod("pg", [{"name": "pg", "image": "postgres:16-alpine", "env": [{"name": "POSTGRES_PASSWORD", "value": "smoke"}]}])
service("aura-pg-pooler", "pg", 5432)
db = {"PORT": "3128", "AURA_DATABASE_HOST": f"aura-pg-pooler.{ns}.svc.cluster.local", "AURA_DATABASE_PORT": "5432",
      "AURA_DATABASE_NAME": "aura", "AURA_DATABASE_USER": "aura", "AURA_DATABASE_PASSWORD": "smoke"}
for mode in ("enforce", "observe"):
    c = {"name": "proxy", "image": image, "imagePullPolicy": "IfNotPresent",
         "env": [{"name": k, "value": v} for k, v in {**db, "AURA_EGRESS_MODE": mode}.items()],
         "readinessProbe": {"httpGet": {"path": "/readyz", "port": 3128}, "periodSeconds": 1}}
    if local:
        c["command"] = ["sh", "-c", "until [ -e /tmp/go ]; do sleep 0.2; done; exec /tmp/proxy"]
    pod(f"proxy-{mode}", [c])
service("aura-egress-proxy", "proxy-enforce", 3128)
service("observe", "proxy-observe", 3128)
print(json.dumps({"apiVersion": "v1", "kind": "List", "items": pods}))
' "$NS" "$IMAGE" "${BIN:+local}" >/tmp/"$NS".json
if [[ -z "$BIN" ]]; then
  kubectl -n aura get secret ghcr-pull -o json \
    | python3 -c 'import json,sys; s=json.load(sys.stdin); s["metadata"]={"name":"ghcr-pull"}; print(json.dumps(s))' \
    | kubectl -n "$NS" apply -f - >/dev/null
fi
kubectl -n "$NS" apply -f /tmp/"$NS".json >/dev/null
rm -f /tmp/"$NS".json

psql() { kubectl -n "$NS" exec -i pg -- psql -v ON_ERROR_STOP=1 -qAt "$@"; }
kubectl -n "$NS" wait --for=condition=Ready pod/pg pod/aura-nodejs-async pod/aura-python-async --timeout=90s >/dev/null
for _ in $(seq 60); do psql -h 127.0.0.1 -U postgres -c 'select 1' >/dev/null 2>&1 && break; sleep 0.5; done
# Not a superuser, owner of the tables: the same standing as the real role, so RLS applies.
psql -U postgres -c "CREATE ROLE aura LOGIN PASSWORD 'smoke'" -c "CREATE DATABASE aura OWNER aura"
psql -U aura -d aura < "$ROOT/deploy/sql/control_meta.sql" 2>/dev/null
psql -U aura -d aura <<'SQL'
BEGIN;
SELECT set_config('app.tenant_id', '11111111-1111-4111-8111-111111111111', true) \g /dev/null
INSERT INTO source_meta (tenant_id, kind, name, version, entrypoint, bundle_uri, checksum, status, egress_hosts) VALUES
  ('11111111-1111-4111-8111-111111111111', 'mcp', 'slack', '1', 'main:factory', 'x', 'x', 'active', '["slack.com:443"]'),
  ('11111111-1111-4111-8111-111111111111', 'mcp', 'inside', '1', 'main:factory', 'x', 'x', 'active', '["kubernetes.default.svc.cluster.local:443"]'),
  ('11111111-1111-4111-8111-111111111111', 'mcp', 'draft', '1', 'main:factory', 'x', 'x', 'pending', '["example.org:443"]');
COMMIT;
BEGIN;
SELECT set_config('app.tenant_id', '22222222-2222-4222-8222-222222222222', true) \g /dev/null
INSERT INTO source_meta (tenant_id, kind, name, version, entrypoint, bundle_uri, checksum, status, egress_hosts) VALUES
  ('22222222-2222-4222-8222-222222222222', 'mcp', 'google', '1', 'main:factory', 'x', 'x', 'active', '["www.googleapis.com:443"]');
COMMIT;
SQL
rows="$(psql -U aura -d aura -c 'SELECT count(*) FROM source_meta')"
[[ "$rows" == 0 ]] || fail "source_meta is readable without a tenant ($rows rows)"
echo "OK   no tenant, no reader flag: no rows"

if [[ -n "$BIN" ]]; then
  for m in enforce observe; do
    kubectl -n "$NS" wait --for=jsonpath='{.status.phase}'=Running "pod/proxy-$m" --timeout=60s >/dev/null
    kubectl -n "$NS" cp "$BIN" "proxy-$m:/tmp/proxy"
    kubectl -n "$NS" exec "proxy-$m" -- sh -c 'chmod +x /tmp/proxy; touch /tmp/go'
  done
fi
kubectl -n "$NS" wait --for=condition=Ready pod/proxy-enforce pod/proxy-observe --timeout=60s >/dev/null
# Ready pods are not yet routable Services.
for h in aura-egress-proxy observe; do
  kubectl -n "$NS" exec aura-nodejs-async -- node -e '
const go = (n) => require("net").connect(3128, process.argv[1]).on("connect", () => process.exit(0))
  .on("error", () => (n ? setTimeout(go, 300, n - 1) : process.exit(1)));
go(60);' "$h.$NS.svc.cluster.local" || fail "service $h not reachable"
done

# Prints "open" when the site itself answered (any HTTP status), "blocked" otherwise.
via_node() { kubectl -n "$NS" exec aura-nodejs-async -- env ${2:+HTTPS_PROXY="$2"} node --no-warnings -e '
fetch(process.argv[1], { signal: AbortSignal.timeout(15000), redirect: "manual" })
  .then(() => console.log("open"), () => console.log("blocked")).then(() => process.exit(0))' "$1"; }
via_python() { kubectl -n "$NS" exec aura-python-async -- python3 -c '
import sys, urllib.error, urllib.request
try:
    urllib.request.urlopen(sys.argv[1], timeout=15); print("open")
except urllib.error.HTTPError: print("open")
except Exception: print("blocked")' "$1"; }
expect() { local want="$1" what="$2" got; shift 2; got="$("$@")"
  [[ "$got" == "$want" ]] && echo "OK   $want  $what" || { echo "BAD  $got  $what (want $want)"; return 1; }; }

pids=()
expect open    "node   slack.com (tenant 1)"          via_node   https://slack.com/ & pids+=($!)
expect open    "node   www.googleapis.com (tenant 2)" via_node   https://www.googleapis.com/ & pids+=($!)
expect open    "python slack.com"                     via_python https://slack.com/ & pids+=($!)
expect blocked "node   example.com (unregistered)"    via_node   https://example.com/ & pids+=($!)
expect blocked "python example.com (unregistered)"    via_python https://example.com/ & pids+=($!)
expect blocked "node   example.org (pending source)"  via_node   https://example.org/ & pids+=($!)
expect open    "node   example.com in observe mode"   via_node   https://example.com/ "http://observe.$NS.svc.cluster.local:3128" & pids+=($!)
bad=0; for p in "${pids[@]}"; do wait "$p" || bad=1; done

# A registered name that leads into the cluster (NO_PROXY keeps normal clients away, so ask directly).
inside="$(kubectl -n "$NS" exec aura-nodejs-async -- node -e '
const s = require("net").connect(3128, process.argv[1], () => s.write("CONNECT kubernetes.default.svc.cluster.local:443 HTTP/1.1\r\n\r\n"));
s.on("data", (d) => { console.log(String(d).split("\r\n").pop()); process.exit(0); });' "aura-egress-proxy.$NS.svc.cluster.local")"
[[ "$inside" == egress_not_public ]] && echo "OK   blocked registered name with a cluster address" || { echo "BAD  $inside"; bad=1; }

psql -U aura -d aura <<'SQL'
BEGIN;
SELECT set_config('app.tenant_id', '11111111-1111-4111-8111-111111111111', true) \g /dev/null
UPDATE source_meta SET status = 'retired' WHERE name = 'slack';
UPDATE source_meta SET status = 'active' WHERE name = 'draft';
COMMIT;
SQL
sleep 7
expect blocked "node   slack.com after retire"      via_node https://slack.com/ || bad=1
expect open    "node   example.org after activate"  via_node https://example.org/ || bad=1
echo "== proxy log =="
kubectl -n "$NS" logs proxy-enforce | tail -12
observed="$(kubectl -n "$NS" logs proxy-observe)"
echo "$observed"
grep -q '^would_deny example.com:443$' <<<"$observed" || bad=1
[[ "$bad" == 0 ]] || fail "see BAD lines"
echo "smoke-egress-proxy: PASS"
