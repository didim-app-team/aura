#!/usr/bin/env bash
# Rust, Node and Python clients against local nats-servers: plaintext, mTLS only, and both at once.
# Uses the product's nats.conf, mixed.conf and nats-certs.sh. No cluster: a stand-in kubectl keeps
# Secrets in a temporary directory. Certificates, data and servers are temporary too.
# Needs: kubectl (client only), nats-server (NATS_SERVER_BIN), openssl, curl, cargo, node + `nats` (NODE_PATH), python + nats-py (PYTHON).
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
NATS_SERVER_BIN="${NATS_SERVER_BIN:-nats-server}"
PYTHON="${PYTHON:-python3}"
fail() { echo "FAIL: $*" >&2; exit 1; }
for bin in kubectl "$NATS_SERVER_BIN" openssl curl cargo node "$PYTHON"; do
  command -v "$bin" >/dev/null || fail "missing $bin"
done
node -e "require('nats')" 2>/dev/null || fail "node package nats not found (set NODE_PATH)"
"$PYTHON" -c 'import nats' 2>/dev/null || fail "python package nats-py not found (set PYTHON)"
(cd "$ROOT" && cargo build -q -p aura-nats-smoke) || fail "cargo build"
RUST_BIN="$(cd "$ROOT" && cargo metadata --format-version 1 --no-deps 2>/dev/null \
  | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>console.log(JSON.parse(s).target_directory))')/debug/aura-nats-smoke"

TMP="$(mktemp -d)"
PIDS=()
cleanup() { kill "${PIDS[@]}" 2>/dev/null || true; wait 2>/dev/null || true; rm -rf "$TMP"; }
trap cleanup EXIT

# Stand-in kubectl: only what nats-certs.sh asks for.
mkdir "$TMP/bin" "$TMP/good" "$TMP/other"
KUBECTL_REAL="$(command -v kubectl)"
export KUBECTL_REAL
cat >"$TMP/bin/kubectl" <<'PY'
#!/usr/bin/env python3
import json, os, pathlib, subprocess, sys
store, a = pathlib.Path(os.environ["FAKE_STORE"]), sys.argv[1:]
store.mkdir(exist_ok=True)
ns = a[a.index("-n") + 1]
def keep(doc):
    (store / (ns + "." + doc["metadata"]["name"])).write_text(json.dumps(doc, sort_keys=True))
if "create" in a:
    args = [x for x in a if x not in ("--dry-run=client", "-o", "yaml")]
    out = subprocess.run([os.environ["KUBECTL_REAL"], *args, "--dry-run=client", "-o", "json"], check=True, capture_output=True).stdout
    if "--dry-run=client" in a: sys.stdout.buffer.write(out)
    else: keep(json.loads(out))
elif "apply" in a: keep(json.load(sys.stdin))
elif "rollout" in a: pass
elif "sts" in a: print(os.environ.get("FAKE_MODE", ""), end="")
elif "secret" in a:
    f = store / f"{ns}.{a[a.index('secret') + 1]}"
    path = next((x for x in a if x.startswith("jsonpath=")), "")
    if not f.exists(): sys.exit(0 if "--ignore-not-found" in a else "not found")
    if path: print(json.loads(f.read_text())["data"][path[len("jsonpath={.data."):-1].replace("\\.", ".")], end="")
    else: print("secret/x")
else: sys.exit(f"stand-in kubectl: {a}")
PY
chmod +x "$TMP/bin/kubectl"
certs() { local ca="$1"; shift; PATH="$TMP/bin:$PATH" FAKE_STORE="$TMP/store-$ca" bash "$ROOT/deploy/scripts/nats-certs.sh" "$@"; }
secret_file() { # ca secret key
  python3 -c 'import base64,json,sys;sys.stdout.buffer.write(base64.b64decode(json.load(open(sys.argv[1]))["data"][sys.argv[2]]))' "$TMP/store-$1/$2" "$3"
}
# Two CAs: `good` is the server's, `other` must be refused.
for ca in good other; do
  certs "$ca" server >/dev/null
  if certs "$ca" client aura-gateway >/dev/null 2>&1; then fail "client certificate before the server offers TLS"; fi
  FAKE_MODE=mixed certs "$ca" client aura-gateway >/dev/null
  for f in ca server-cert server-key; do secret_file "$ca" aura.aura-nats-mtls "$f.pem" >"$TMP/$ca/$f.pem"; done
  for f in cert key; do secret_file "$ca" aura.nats-tls.aura-gateway "$f.pem" >"$TMP/$ca/client-$f.pem"; done
done
[[ "$(secret_file good aura.nats-tls.aura-gateway NATS_TLS_KEY_FILE)" == /etc/nats-tls/key.pem ]] || fail "Secret must carry the file paths"
cp -r "$TMP/store-good" "$TMP/before"
FAKE_MODE=mixed certs good client aura-gateway >/dev/null; certs good server >/dev/null
diff -r "$TMP/before" "$TMP/store-good" >/dev/null || fail "a valid certificate must be kept"
RENEW=1 FAKE_MODE=mixed certs good client aura-gateway >/dev/null
[[ "$(secret_file good aura.nats-tls.aura-gateway cert.pem)" != "$(<"$TMP/good/client-cert.pem")" ]] || fail "RENEW=1 must issue a new certificate"
echo "OK: nats-certs.sh issues, keeps and renews"
# Right CA for the server, but a certificate signed by the other one.
mkdir "$TMP/badcert"; cp "$TMP/good/ca.pem" "$TMP/badcert/"; cp "$TMP/other/"client-*.pem "$TMP/badcert/"

# The product's nats.conf, with only paths and ports changed.
free_ports() { node -e 'const n=require("net");const s=[1,2,3,4,5,6].map(()=>n.createServer().listen(0,"127.0.0.1"));setTimeout(()=>{console.log(s.map(x=>x.address().port).join(" "));process.exit()},100)'; }
read -r -a PORTS <<<"$(free_ports)"
declare -A PORT MON CONF
i=0
for mode in plain mtls mixed; do
  mkdir "$TMP/$mode"; CONF[$mode]="$TMP/$mode/nats.conf"
  PORT[$mode]=${PORTS[$i]}; MON[$mode]=${PORTS[$((i + 1))]}; i=$((i + 2))
  sed -e "s#/etc/nats/certs#$TMP/good#; s#\"/data\"#\"$TMP/js-$mode\"#" \
    -e "s#0.0.0.0:4222#127.0.0.1:${PORT[$mode]}#; s#0.0.0.0:8222#127.0.0.1:${MON[$mode]}#" \
    "$ROOT/deploy/k8s/nats-mtls/nats.conf" >"$TMP/$mode/nats.conf"
done
sed -i.bak '/^tls {/,/^}/d' "$TMP/plain/nats.conf"
cp "$ROOT/deploy/k8s/nats-mtls/mixed.conf" "$TMP/mixed/"; CONF[mixed]="$TMP/mixed/mixed.conf"
for mode in plain mtls mixed; do
  "$NATS_SERVER_BIN" -c "${CONF[$mode]}" >"$TMP/$mode.log" 2>&1 &
  PIDS+=($!)
  for _ in $(seq 50); do curl -fs "localhost:${MON[$mode]}/healthz" >/dev/null && break; sleep 0.1; done
  curl -fs "localhost:${MON[$mode]}/healthz" >/dev/null || { cat "$TMP/$mode.log" >&2; fail "nats-server $mode"; }
done

# The services' own connection code; each closes after one round trip.
cat >"$TMP/node.js" <<JS
const { createNatsDeps } = require('$ROOT/services/agent-invoke/nodejs/nats-deps.js');
createNatsDeps({}).then(async ({ nc }) => { await nc.flush(); await nc.close(); process.exit(0); })
  .catch((e) => { console.error(String(e)); process.exit(1); });
JS
cat >"$TMP/client.py" <<PY
import asyncio, sys
sys.path.insert(0, "$ROOT/services/agent-invoke/python")
from nats_deps import create_nats_deps
async def main():
    d = await create_nats_deps()
    await d["nc"].flush(); await d["nc"].close()
asyncio.run(main())
PY

run_client() { # lang mode certs
  local url="nats://localhost:${PORT[$2]}" env=()
  [[ "$3" == none ]] || env=(NATS_TLS_CA_FILE="$TMP/$3/ca.pem" NATS_TLS_CERT_FILE="$TMP/$3/client-cert.pem" NATS_TLS_KEY_FILE="$TMP/$3/client-key.pem")
  local cmd
  case "$1" in
    rust) cmd=("$RUST_BIN") ;;
    node) cmd=(node "$TMP/node.js") ;;
    python) cmd=("$PYTHON" "$TMP/client.py") ;;
  esac
  env -u NATS_TLS_CA_FILE -u NATS_TLS_CERT_FILE -u NATS_TLS_KEY_FILE \
    NATS_URL="$url" AURA_NATS_URL="$url" PYTHONDONTWRITEBYTECODE=1 "${env[@]}" timeout 10 "${cmd[@]}"
}
# "tls" or "plaintext", for the connection that closed last.
last_connection() {
  curl -fs "localhost:${MON[$1]}/connz?state=closed&sort=stop" | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{const c=JSON.parse(s).connections.sort((a,b)=>new Date(b.stop)-new Date(a.stop))[0];console.log(c.tls_version?"tls":"plaintext")})'
}

# Per server in parallel; one client at a time on each, so last_connection is unambiguous.
check() { # mode certs expected(tls|plaintext|refused)
  local lang got
  for lang in rust node python; do
    if run_client "$lang" "$1" "$2" >"$TMP/out-$1" 2>&1; then sleep 0.2; got="$(last_connection "$1")"; else got=refused; fi
    if [[ "$got" == "$3" ]]; then echo "OK: server=$1 certs=$2 $lang -> $got"
    else echo "FAIL: server=$1 certs=$2 $lang -> $got, expected $3"; tail -5 "$TMP/out-$1"; touch "$TMP/failed"; fi
  done
}
CHECKS=()
(check plain none plaintext; check plain good refused) & CHECKS+=($!)
(check mtls good tls; check mtls none refused; check mtls badcert refused) & CHECKS+=($!)
(check mixed good tls; check mixed none plaintext) & CHECKS+=($!)
wait "${CHECKS[@]}"
[[ ! -e "$TMP/failed" ]] || fail "see above"
echo "smoke-nats-mtls: PASS"
