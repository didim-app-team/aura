#!/usr/bin/env bash
# Rust, Node and Python clients against local nats-servers: plaintext, mTLS only, and both at once.
# No cluster. Certificates, data and servers are temporary.
# Needs: nats-server (NATS_SERVER_BIN), openssl, curl, cargo, node + `nats` (NODE_PATH), python + nats-py (PYTHON).
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
NATS_SERVER_BIN="${NATS_SERVER_BIN:-nats-server}"
PYTHON="${PYTHON:-python3}"
fail() { echo "FAIL: $*" >&2; exit 1; }
for bin in "$NATS_SERVER_BIN" openssl curl cargo node "$PYTHON"; do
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

# Two CAs: `good` is the server's, `other` must be refused.
for ca in good other; do
  mkdir "$TMP/$ca"
  openssl req -x509 -newkey ec -pkeyopt ec_paramgen_curve:P-256 -nodes -days 1 -subj "/CN=$ca" \
    -keyout "$TMP/$ca/ca.key" -out "$TMP/$ca/ca.pem" 2>/dev/null
  for n in server client; do
    openssl req -newkey ec -pkeyopt ec_paramgen_curve:P-256 -nodes -subj "/CN=$n" \
      -keyout "$TMP/$ca/$n-key.pem" -out "$TMP/$ca/$n.csr" 2>/dev/null
    openssl x509 -req -in "$TMP/$ca/$n.csr" -CA "$TMP/$ca/ca.pem" -CAkey "$TMP/$ca/ca.key" \
      -set_serial "$RANDOM" -days 1 -out "$TMP/$ca/$n-cert.pem" \
      -extfile <(printf 'subjectAltName=DNS:localhost\nextendedKeyUsage=serverAuth,clientAuth\n') 2>/dev/null
  done
done
# Right CA for the server, but a certificate signed by the other one.
mkdir "$TMP/badcert"; cp "$TMP/good/ca.pem" "$TMP/badcert/"; cp "$TMP/other/"client-*.pem "$TMP/badcert/"

# The product's nats.conf, with only paths and ports changed.
free_ports() { node -e 'const n=require("net");const s=[1,2,3,4,5,6].map(()=>n.createServer().listen(0,"127.0.0.1"));setTimeout(()=>{console.log(s.map(x=>x.address().port).join(" "));process.exit()},100)'; }
read -r -a PORTS <<<"$(free_ports)"
declare -A PORT MON
i=0
for mode in plain mtls mixed; do
  PORT[$mode]=${PORTS[$i]}; MON[$mode]=${PORTS[$((i + 1))]}; i=$((i + 2))
  sed -e "s#/etc/nats/certs#$TMP/good#; s#\"/data\"#\"$TMP/js-$mode\"#" \
    -e "s#0.0.0.0:4222#127.0.0.1:${PORT[$mode]}#; s#0.0.0.0:8222#127.0.0.1:${MON[$mode]}#" \
    "$ROOT/deploy/k8s/nats-mtls/nats.conf" >"$TMP/$mode.conf"
done
sed -i.bak '/^tls {/,/^}/d' "$TMP/plain.conf"
echo 'allow_non_tls: true' >>"$TMP/mixed.conf"
for mode in plain mtls mixed; do
  "$NATS_SERVER_BIN" -c "$TMP/$mode.conf" >"$TMP/$mode.log" 2>&1 &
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
