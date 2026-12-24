#!/usr/bin/env bash
# Private CA and certificates for NATS mTLS (deploy/docs/nats-mtls-secrets.md). Never prints a key.
#   nats-certs.sh server              CA + server certificate. Changes nothing that is running.
#   nats-certs.sh client <name>...    Client certificate(s): the workload uses mTLS from its next restart.
#   nats-certs.sh wire <name>...      Adds the optional certificate mount to a running workload, nothing else.
#   nats-certs.sh names               Known client names.
#   nats-certs.sh status [--require-tls]   Certificate expiry and who is connected how. Reads only.
#                                     --require-tls: fails if closing plaintext would cut anyone off.
# A certificate valid for 30 more days is kept unless RENEW=1. The CA is never replaced.
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
NS="${AURA_NS:-aura}"
FN_NS="${AURA_FUNCTION_NS:-default}"
DAYS="${CERT_DAYS:-365}"
MOUNT=/etc/nats-tls
CLIENTS=(aura-gateway aura-control-admin aura-nats-rpc-bridge aura-nats-task-bridge aura-memory-capture
  aura-compliance-erase aura-memory-ttl-cron aura-memory-archive-cron aura-memory-object-gc-cron
  aura-memory-embed-cron aura-otlp-ingester aura-llm-gateway aura-functions aura-ops)

fail() { echo "FAIL: $*" >&2; exit 1; }
for c in kubectl openssl base64 python3; do command -v "$c" >/dev/null || fail "need $c"; done
umask 077
TMP="$(mktemp -d)"
trap 'rm -rf "$TMP"' EXIT

ns_of() { if [[ "$1" == aura-functions ]]; then echo "$FN_NS"; else echo "$NS"; fi; }
# --ignore-not-found: only "not there" may lead to a new CA, never an API error.
exists() { local out; out="$(kubectl -n "$1" get secret "$2" --ignore-not-found -o name)" || fail "cannot read Secret $1/$2"; [[ -n "$out" ]]; }
read_key() { kubectl -n "$1" get secret "$2" -o jsonpath="{.data.${3//./\\.}}" | base64 -d; }
# Server-side: no copy of the key in a last-applied annotation.
put_secret() { local ns="$1" name="$2"; shift 2
  kubectl -n "$ns" create secret generic "$name" "$@" --dry-run=client -o yaml \
    | kubectl -n "$ns" apply --server-side --force-conflicts -f - >/dev/null; }

load_ca() {
  read_key "$NS" aura-nats-ca ca.pem >"$TMP/ca.pem"
  read_key "$NS" aura-nats-ca ca-key.pem >"$TMP/ca-key.pem"
  openssl x509 -in "$TMP/ca.pem" -noout -checkend $((DAYS * 86400)) >/dev/null \
    || fail "CA expires before a new certificate would; replace it by hand"
}

issue() { # cn usage san -> $TMP/cert.pem $TMP/key.pem
  openssl req -newkey ec -pkeyopt ec_paramgen_curve:P-256 -nodes -subj "/O=aura/CN=$1" \
    -keyout "$TMP/key.pem" -out "$TMP/req.pem" 2>/dev/null
  openssl x509 -req -in "$TMP/req.pem" -CA "$TMP/ca.pem" -CAkey "$TMP/ca-key.pem" -days "$DAYS" \
    -set_serial "0x$(openssl rand -hex 16)" -out "$TMP/cert.pem" -extfile <(printf '%s\n' \
      "basicConstraints=critical,CA:FALSE" "keyUsage=critical,digitalSignature" \
      "extendedKeyUsage=$2" "subjectAltName=$3") 2>/dev/null
  openssl verify -CAfile "$TMP/ca.pem" "$TMP/cert.pem" >/dev/null || fail "certificate for $1 does not verify"
}

still_good() { # ns secret key
  [[ "${RENEW:-0}" != 1 ]] && exists "$1" "$2" || return 1
  read_key "$1" "$2" "$3" >"$TMP/old.pem"
  openssl x509 -in "$TMP/old.pem" -noout -checkend $((30 * 86400)) >/dev/null 2>&1 \
    && openssl verify -CAfile "$TMP/ca.pem" "$TMP/old.pem" >/dev/null 2>&1
}

cmd_server() {
  if ! exists "$NS" aura-nats-ca; then
    openssl req -x509 -newkey ec -pkeyopt ec_paramgen_curve:P-256 -nodes -days 3650 -subj "/O=aura/CN=aura-nats-ca" \
      -addext "keyUsage=critical,keyCertSign,cRLSign" -keyout "$TMP/ca-key.pem" -out "$TMP/ca.pem" 2>/dev/null
    # `create`, not apply: two runs at once must not replace each other's CA.
    kubectl -n "$NS" create secret generic aura-nats-ca --from-file="$TMP/ca.pem" --from-file="$TMP/ca-key.pem" >/dev/null
    echo "OK: created CA (Secret $NS/aura-nats-ca)"
  fi
  load_ca
  if still_good "$NS" aura-nats-mtls server-cert.pem; then echo "OK: server certificate kept"; return; fi
  issue nats serverAuth "DNS:nats,DNS:nats.$NS,DNS:nats.$NS.svc,DNS:nats.$NS.svc.cluster.local,DNS:localhost"
  put_secret "$NS" aura-nats-mtls --from-file="$TMP/ca.pem" --from-file=server-cert.pem="$TMP/cert.pem" --from-file=server-key.pem="$TMP/key.pem"
  echo "OK: server certificate (Secret $NS/aura-nats-mtls). A NATS already on TLS needs a restart."
}

cmd_client() {
  [[ $# -gt 0 ]] || fail "client name(s) required: ${CLIENTS[*]}"
  local name ns mode
  for name in "$@"; do [[ " ${CLIENTS[*]} " == *" $name "* ]] || fail "unknown client $name"; done
  # A workload with a certificate refuses a plaintext server, so the server must come first.
  mode="$(kubectl -n "$NS" get sts nats -o jsonpath='{.metadata.labels.aura\.swfactory\.io/mtls}')"
  [[ "$mode" == true || "$mode" == mixed ]] || fail "NATS does not offer TLS yet: apply deploy/k8s/nats-mtls-mixed first"
  kubectl -n "$NS" rollout status sts/nats --timeout=60s >/dev/null || fail "NATS is not ready"
  exists "$NS" aura-nats-ca || fail "no CA: run '$0 server' first"
  load_ca
  for name in "$@"; do
    ns="$(ns_of "$name")"
    if still_good "$ns" "nats-tls.$name" cert.pem; then echo "OK: $name kept"; continue; fi
    issue "$name" clientAuth "DNS:$name"
    # The paths sit in the same Secret: it exists completely (mTLS) or not at all (plaintext).
    put_secret "$ns" "nats-tls.$name" --from-file="$TMP/ca.pem" --from-file="$TMP/cert.pem" --from-file="$TMP/key.pem" \
      --from-literal=NATS_TLS_CA_FILE="$MOUNT/ca.pem" --from-literal=NATS_TLS_CERT_FILE="$MOUNT/cert.pem" \
      --from-literal=NATS_TLS_KEY_FILE="$MOUNT/key.pem"
    echo "OK: $name (Secret $ns/nats-tls.$name)"
  done
}

# apply-ghcr-pin.sh changes only the image of most workloads, and applying a manifest would bring back
# the image it names. So: take just the nats-tls parts out of the manifest and patch those in.
cmd_wire() {
  [[ $# -gt 0 ]] || fail "client name(s) required"
  local name kind dir
  for name in "$@"; do
    [[ " ${CLIENTS[*]} " == *" $name "* ]] || fail "unknown client $name"
    case "$name" in
      aura-functions) fail "aura-functions: bash deploy/scripts/apply-runtime-envs.sh" ;;
      aura-ops) fail "aura-ops needs no wiring" ;;
      aura-memory-embed-cron) kind=cronjob; dir=memory-embed-job ;;
      *-cron) kind=cronjob; dir="${name#aura-}"; dir="${dir%-cron}" ;;
      *) kind=deployment; dir="${name#aura-}" ;;
    esac
    kubectl create --dry-run=client -o json -k "$ROOT/deploy/k8s/$dir" >"$TMP/manifest.json"
    python3 - "$TMP/manifest.json" "$kind" "$name" >"$TMP/patch.json" <<'PY'
import json, sys
text, docs, at = open(sys.argv[1]).read(), [], 0
while text[at:].strip():
    at += len(text[at:]) - len(text[at:].lstrip())
    doc, at = json.JSONDecoder().raw_decode(text, at)
    docs += doc.get("items", [doc])
[o] = [d for d in docs if (d["kind"].lower(), d["metadata"]["name"]) == tuple(sys.argv[2:4])]
cron = o["kind"] == "CronJob"
pod = (o["spec"]["jobTemplate"] if cron else o)["spec"]["template"]["spec"]
c = pod["containers"][0]
patch = {"spec": {"template": {"spec": {
    "volumes": [v for v in pod["volumes"] if v["name"] == "nats-tls"],
    "containers": [{"name": c["name"],
                    "env": [e for e in c["env"] if e["name"].startswith("NATS_TLS_")],
                    "volumeMounts": [m for m in c["volumeMounts"] if m["name"] == "nats-tls"]}]}}}}
assert len(patch["spec"]["template"]["spec"]["containers"][0]["env"]) == 3
print(json.dumps({"spec": {"jobTemplate": patch}} if cron else patch))
PY
    kubectl -n "$NS" patch "$kind" "$name" --type strategic --patch-file "$TMP/patch.json"
  done
}

cmd_status() {
  local name ns secret file end issued=0 since missing=()
  for name in server "${CLIENTS[@]}"; do
    if [[ "$name" == server ]]; then ns="$NS" secret=aura-nats-mtls file=server-cert.pem
    else ns="$(ns_of "$name")" secret="nats-tls.$name" file=cert.pem; fi
    if exists "$ns" "$secret"; then
      read_key "$ns" "$secret" "$file" >"$TMP/cert.pem"
      end="$(openssl x509 -in "$TMP/cert.pem" -noout -enddate | cut -d= -f2)"
      openssl x509 -in "$TMP/cert.pem" -noout -checkend 0 >/dev/null || { end+=" (expired)"; missing+=("$name"); }
      since="$(date -d "$(openssl x509 -in "$TMP/cert.pem" -noout -startdate | cut -d= -f2)" +%s)"
      if (( since > issued )); then issued=$since; fi
    else end="none (plaintext)"; missing+=("$name"); fi
    printf '%-28s %s\n' "$name" "$end"
  done
  echo
  kubectl get pods -A -o json >"$TMP/pods.json"
  kubectl get deployments,statefulsets,daemonsets,cronjobs -A -o json >"$TMP/workloads.json"
  # Names and times only, never the values.
  kubectl get secrets -A -o custom-columns=NS:.metadata.namespace,NAME:.metadata.name,AT:.metadata.creationTimestamp \
    --no-headers >"$TMP/secrets.txt"
  local connz="/api/v1/namespaces/$NS/pods/nats-0:8222/proxy/connz?limit=20000"
  kubectl get --raw "$connz" >"$TMP/open.json"
  kubectl get --raw "$connz&state=closed" >"$TMP/closed.json"
  python3 - "$TMP" "$issued" "${1:-}" "${missing[@]}" <<'PY'
import json, re, sys
from datetime import datetime
tmp, issued, mode, missing = sys.argv[1], int(sys.argv[2]), sys.argv[3], sys.argv[4:]
load = lambda name: json.load(open(f"{tmp}/{name}.json"))
def seconds(t):
    return datetime.fromisoformat(re.sub(r"\.\d+", "", t).replace("Z", "+00:00")).timestamp()
def connections(name):
    d = load(name)
    if len(d["connections"]) < d["total"]:
        sys.exit(f"FAIL: only {len(d['connections'])} of {d['total']} connections listed")
    return d["connections"]
name_of = lambda o: o["metadata"]["namespace"] + "/" + o["metadata"]["name"]

pods = [p for p in load("pods")["items"] if p["status"].get("phase") == "Running"]
by_ip = {p["status"].get("podIP"): name_of(p) for p in pods if not p["spec"].get("hostNetwork")}
who = lambda c: by_ip.get(c["ip"], c["ip"])
conns = connections("open")
for c in sorted(conns, key=who):
    tls = c.get("tls_version")
    print(f"{'TLS ' + tls if tls else 'plaintext':<10} {who(c)}")
plain = [c for c in conns if not c.get("tls_version")]
print(f"\n{len(conns)} connections, {len(plain)} plaintext")

problems = [f"no valid certificate: {n}" for n in missing] + [f"connected in plaintext: {who(c)}" for c in plain]
# Came and went in plaintext since the newest certificate was issued: a job or somebody's CLI. The pod is
# usually gone, so only the address is known. `lang` is empty for a bare TCP probe.
for c in connections("closed"):
    if not c.get("tls_version") and c.get("lang") and seconds(c["start"]) > issued:
        problems.append(f"was connected in plaintext: {c['ip']} {c.get('name') or c['lang']} at {c['start'][:19]}Z")
# Not connected now, perhaps scaled to 0 or waiting for its schedule.
for o in load("workloads")["items"]:
    spec = json.dumps(o["spec"])
    if re.search(r'nats[^"\s]*:4222', spec) and '"nats-tls.' not in spec:
        problems.append(f"uses NATS without a certificate setting: {o['kind']} {name_of(o)}")
# The TLS variables are read when the container starts.
made = {(ns, name): seconds(at) for ns, name, at in (line.split() for line in open(f"{tmp}/secrets.txt"))}
for p in pods:
    for secret in set(re.findall(r'"(nats-tls\.[\w-]+)"', json.dumps(p["spec"]))):
        if made.get((p["metadata"]["namespace"], secret), 0) > seconds(p["status"]["startTime"]):
            problems.append(f"started before its certificate existed, restart it: {name_of(p)}")
for line in problems:
    print("NOT READY:", line)
if not problems:
    print("OK: nothing depends on plaintext")
sys.exit(1 if problems and mode == "--require-tls" else 0)
PY
}

CMD="${1:-}"; shift || true
case "$CMD" in
  server) cmd_server ;;
  client) cmd_client "$@" ;;
  wire) cmd_wire "$@" ;;
  names) printf '%s\n' "${CLIENTS[@]}" ;;
  status) cmd_status "$@" ;;
  *) sed -n '3,9s/^# *//p' "$0"; exit 2 ;;
esac
