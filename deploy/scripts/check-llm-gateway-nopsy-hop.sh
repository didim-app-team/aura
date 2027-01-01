#!/usr/bin/env bash
# Local live hop: aura-llm-gateway against a real sibling nopsy-gateway.
# CI has no ../nopsy, so the live half SKIPs. Static doc checks always run.
# Exit 0 on PASS. Non-goals: cluster · Valkey · Nopsy ML · shared quota/$ budget.
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
NOPSY_ROOT="${NOPSY_ROOT:-"$ROOT/../nopsy"}"
DOC="$ROOT/deploy/docs/llm-gateway.md"
DESIGN="$ROOT/services/llm-gateway/DESIGN.md"
ROADMAP="$ROOT/ROADMAP.md"
SETUP="$ROOT/deploy/SETUP.md"
AGENTS="$ROOT/AGENTS.md"

fail() { echo "FAIL: $*" >&2; exit 1; }
ok() { echo "OK: $*"; }

grep -q 'check-llm-gateway-nopsy-hop' "$DESIGN" || fail "DESIGN must name check-llm-gateway-nopsy-hop.sh"
grep -q 'check-llm-gateway-nopsy-hop' "$DOC" || fail "llm-gateway.md must name check-llm-gateway-nopsy-hop.sh"
grep -q 'check-llm-gateway-nopsy-hop' "$ROADMAP" || fail "ROADMAP must name check-llm-gateway-nopsy-hop.sh"
grep -q 'check-llm-gateway-nopsy-hop' "$SETUP" || fail "SETUP must name check-llm-gateway-nopsy-hop.sh"
grep -q 'check-llm-gateway-nopsy-hop' "$AGENTS" || fail "AGENTS must name check-llm-gateway-nopsy-hop.sh"
grep -q 'vault_roundtrip: false' "$DESIGN" || fail "DESIGN must keep hop key vault_roundtrip: false"
grep -q 'Cache-Control: no-store' "$DESIGN" || fail "DESIGN must keep Cache-Control: no-store"
grep -q '64 MiB' "$DESIGN" || fail "DESIGN must keep hop-only Nopsy JSON 64 MiB"
grep -q 'GET /v1/models' "$DESIGN" || fail "DESIGN must keep embeddings hop models 401"
grep -q '홉하면 `400`' "$DESIGN" || fail "DESIGN must keep live hop virtual model 400"
grep -q 'chat·embeddings 모두 Nopsy가 `400`' "$DESIGN" || fail "DESIGN must keep leftover PII on chat and embeddings"
grep -q '파일이 없거나 JSON이 아니면 맵을 비운다' "$DESIGN" || fail "DESIGN must keep fail-closed key file reload"
grep -q 'key_file_missing_or_invalid_clears_map' "$ROOT/services/llm-gateway/src/hop_tests.rs" || fail "hop tests must clear the map when the key file is gone"
ok "docs name the live hop check"

if [[ ! -d "$NOPSY_ROOT/crates/nopsy-gateway" ]]; then
  echo "check-llm-gateway-nopsy-hop: SKIP (no sibling nopsy at $NOPSY_ROOT)"
  exit 0
fi

PY=python3
[[ -x "$ROOT/.venv/bin/python" ]] && PY="$ROOT/.venv/bin/python"

(cd "$NOPSY_ROOT" && cargo build -p nopsy-gateway --quiet)
(cd "$ROOT" && cargo build -p aura-llm-gateway --bin aura-llm-gateway --quiet)
NOPSY_BIN="$NOPSY_ROOT/target/debug/nopsy-gateway"
AURA_BIN="$ROOT/target/debug/aura-llm-gateway"
[[ -x "$NOPSY_BIN" ]] || fail "missing $NOPSY_BIN"
[[ -x "$AURA_BIN" ]] || fail "missing $AURA_BIN"

TMP="$(mktemp -d "${TMPDIR:-/tmp}/aura-nopsy-hop.XXXXXX")"
PIDS=()
cleanup() {
  local pid
  for pid in "${PIDS[@]+"${PIDS[@]}"}"; do
    kill "$pid" 2>/dev/null || true
  done
  wait 2>/dev/null || true
  rm -rf "$TMP"
}
trap cleanup EXIT

SECRET_HASH="$("$PY" -c 'import hashlib; print(hashlib.sha256(b"s3cret").hexdigest())')"
PORTS="$("$PY" - <<'PY'
import socket
socks = [socket.socket() for _ in range(4)]
for s in socks:
    s.bind(("127.0.0.1", 0))
print(" ".join(str(s.getsockname()[1]) for s in socks))
for s in socks:
    s.close()
PY
)"
read -r MOCK_PORT NOPSY_PORT PROXY_PORT AURA_PORT <<<"$PORTS"

cat >"$TMP/models.yaml" <<'YAML'
- { name: exaone, task: chat, modalities: [text, image], max_model_len: 32768 }
- { name: bge-m3, task: embedding, max_model_len: 8192 }
YAML

cat >"$TMP/virtual_models.yaml" <<'YAML'
virtual_models:
  - { name: nopsy-auto, task: chat, default_targets: [{ model: exaone }] }
YAML

cat >"$TMP/keys.yaml" <<YAML
- key_id: vk_test
  tenant_id: hop
  secret_sha256: $SECRET_HASH
  allowed_models: [exaone, bge-m3, nopsy-auto]
  rpm_limit: 600
  tpm_limit: 100000
  max_concurrent_streams: 8
  semantic_cache_enabled: false
  vault_roundtrip: false
YAML

cat >"$TMP/gateway.yaml" <<YAML
listen: 127.0.0.1:$NOPSY_PORT
keys_file: $TMP/keys.yaml
models_file: $TMP/models.yaml
virtual_models_file: $TMP/virtual_models.yaml
health_routing: false
endpoints:
  exaone: ["http://127.0.0.1:$MOCK_PORT"]
  bge-m3: ["http://127.0.0.1:$MOCK_PORT"]
cache: {}
YAML

cat >"$TMP/keys.json" <<'JSON'
{"tenants":{"t1":"nopsy_vk_test_s3cret","t-bad":"nopsy_vk_test_wrong"}}
JSON

cat >"$TMP/providers.json" <<JSON
{
  "providers": [
    {"name":"nopsy","kind":"nopsy","baseUrl":"http://127.0.0.1:$PROXY_PORT/v1"}
  ],
  "embeddings": {
    "name":"nopsy","kind":"nopsy","model":"bge-m3","baseUrl":"http://127.0.0.1:$PROXY_PORT/v1"
  },
  "routing": {
    "tiers": {"simple":"exaone","medium":"exaone","complex":"exaone"}
  }
}
JSON

"$PY" - "$MOCK_PORT" "$TMP/mock.json" >"$TMP/mock.log" 2>&1 <<'PY' &
import json, sys
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

port = int(sys.argv[1])
state_path = sys.argv[2]
state = {"calls": 0, "chat": [], "embed": []}

def dump():
    with open(state_path, "w") as f:
        json.dump(state, f)

class H(BaseHTTPRequestHandler):
    def log_message(self, *_):
        return
    def _read(self):
        n = int(self.headers.get("Content-Length") or 0)
        return self.rfile.read(n) if n else b""
    def _send(self, code, body):
        raw = json.dumps(body).encode()
        self.send_response(code)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(raw)))
        self.end_headers()
        self.wfile.write(raw)
    def do_POST(self):
        body = json.loads(self._read() or b"{}")
        state["calls"] += 1
        if self.path.endswith("/embeddings"):
            state["embed"].append(body)
            dump()
            self._send(200, {"data":[{"index":0,"embedding":[0.1,0.2]}], "usage":{"prompt_tokens":2}})
            return
        state["chat"].append(body)
        dump()
        content = ""
        msgs = body.get("messages") or []
        if msgs:
            content = msgs[-1].get("content") or ""
        self._send(200, {
            "choices":[{"message":{"role":"assistant","content": content},"finish_reason":"stop"}],
            "usage":{"prompt_tokens":3,"completion_tokens":2},
        })

dump()
ThreadingHTTPServer(("127.0.0.1", port), H).serve_forever()
PY
PIDS+=("$!")

"$NOPSY_BIN" --config "$TMP/gateway.yaml" >"$TMP/nopsy.log" 2>&1 &
PIDS+=("$!")

"$PY" - "$PROXY_PORT" "$NOPSY_PORT" "$TMP/proxy.json" >"$TMP/proxy.log" 2>&1 <<'PY' &
import json, sys, urllib.error, urllib.request
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

listen = int(sys.argv[1])
upstream = f"http://127.0.0.1:{sys.argv[2]}"
state_path = sys.argv[3]
state = {"calls": 0, "reqs": []}

def dump():
    with open(state_path, "w") as f:
        json.dump(state, f)

class H(BaseHTTPRequestHandler):
    def log_message(self, *_):
        return
    def _proxy(self):
        n = int(self.headers.get("Content-Length") or 0)
        body = self.rfile.read(n) if n else b""
        rec = {
            "method": self.command,
            "path": self.path,
            "authorization": self.headers.get("Authorization") or "",
            "cache_control": self.headers.get("Cache-Control") or "",
            "body": body.decode("utf-8", "replace"),
        }
        state["calls"] += 1
        state["reqs"].append(rec)
        dump()
        req = urllib.request.Request(
            upstream + self.path,
            data=body if self.command != "GET" else None,
            method=self.command,
        )
        for k in ("Authorization", "Content-Type", "Cache-Control"):
            if self.headers.get(k):
                req.add_header(k, self.headers.get(k))
        try:
            with urllib.request.urlopen(req, timeout=30) as resp:
                raw = resp.read()
                self.send_response(resp.status)
                for k, v in resp.headers.items():
                    if k.lower() in ("transfer-encoding", "connection"):
                        continue
                    self.send_header(k, v)
                self.end_headers()
                self.wfile.write(raw)
        except urllib.error.HTTPError as e:
            raw = e.read()
            self.send_response(e.code)
            self.send_header("Content-Type", e.headers.get("Content-Type") or "application/json")
            self.send_header("Content-Length", str(len(raw)))
            self.end_headers()
            self.wfile.write(raw)
    def do_GET(self):
        self._proxy()
    def do_POST(self):
        self._proxy()

dump()
ThreadingHTTPServer(("127.0.0.1", listen), H).serve_forever()
PY
PIDS+=("$!")

wait_http() {
  local url="$1" want="$2" i
  for i in $(seq 1 50); do
    if "$PY" - "$url" "$want" <<'PY'
import sys, urllib.error, urllib.request
url, want = sys.argv[1], int(sys.argv[2])
try:
    with urllib.request.urlopen(url, timeout=1) as r:
        sys.exit(0 if r.status == want else 1)
except urllib.error.HTTPError as e:
    sys.exit(0 if e.code == want else 1)
except Exception:
    sys.exit(1)
PY
    then
      return 0
    fi
    sleep 0.1
  done
  return 1
}

wait_http "http://127.0.0.1:$MOCK_PORT/" 501 || true
wait_http "http://127.0.0.1:$NOPSY_PORT/v1/models" 401 || {
  echo "--- nopsy.log ---" >&2
  cat "$TMP/nopsy.log" >&2
  fail "nopsy-gateway did not start"
}
wait_http "http://127.0.0.1:$PROXY_PORT/v1/models" 401 || fail "hop proxy did not start"

AURA_LLM_PROVIDERS_FILE="$TMP/providers.json" \
AURA_NOPSY_KEYS_FILE="$TMP/keys.json" \
PORT="$AURA_PORT" \
  "$AURA_BIN" >"$TMP/aura.log" 2>&1 &
PIDS+=("$!")

wait_http "http://127.0.0.1:$AURA_PORT/healthz" 200 || {
  echo "--- aura.log ---" >&2
  cat "$TMP/aura.log" >&2
  fail "aura-llm-gateway did not start"
}

"$PY" - "$AURA_PORT" "$NOPSY_PORT" "$TMP" <<'PY' || fail "live hop assertions failed"
import json, os, sys, urllib.error, urllib.request

aura = f"http://127.0.0.1:{sys.argv[1]}"
nopsy = f"http://127.0.0.1:{sys.argv[2]}"
tmp = sys.argv[3]
token = "nopsy_vk_test_s3cret"

def load(name):
    with open(os.path.join(tmp, name)) as f:
        return json.load(f)

def req_raw(url, method="GET", body=None, headers=None, timeout=10):
    data = None if body is None else json.dumps(body).encode()
    r = urllib.request.Request(url, data=data, method=method)
    for k, v in (headers or {}).items():
        r.add_header(k, v)
    if body is not None:
        r.add_header("Content-Type", "application/json")
    try:
        with urllib.request.urlopen(r, timeout=timeout) as resp:
            raw = resp.read()
            return resp.status, {k.lower(): v for k, v in resp.headers.items()}, raw
    except urllib.error.HTTPError as e:
        return e.code, {k.lower(): v for k, v in e.headers.items()}, e.read()

def req(url, method="GET", body=None, headers=None, timeout=10):
    status, hdrs, raw = req_raw(url, method, body, headers, timeout)
    try:
        parsed = json.loads(raw or b"{}")
    except json.JSONDecodeError:
        parsed = {"raw": raw.decode("utf-8", "replace")}
    return status, hdrs, parsed

def chat(text, tenant="t1"):
    return req(
        aura + "/v1/chat/completions",
        "POST",
        {"model": "exaone", "messages": [{"role": "user", "content": text}]},
        {"X-Aura-Tenant-Id": tenant} if tenant is not None else {},
    )

def must(cond, msg):
    if not cond:
        raise SystemExit(msg)

proxy_before = load("proxy.json")["calls"]
st, _, body = chat("hello", tenant="missing")
must(st == 403, f"missing mapping want 403 got {st} {body}")
must(load("proxy.json")["calls"] == proxy_before, "missing mapping must not call Nopsy")

st, _, body = req(nopsy + "/v1/chat/completions", "POST",
                  {"model": "exaone", "messages": [{"role": "user", "content": "x"}]})
must(st == 401, f"nopsy no token want 401 got {st} {body}")

st, _, body = req(nopsy + "/v1/chat/completions", "POST",
                  {"model": "exaone", "messages": [{"role": "user", "content": "x"}]},
                  {"Authorization": "Bearer nopsy_vk_test_wrong"})
must(st == 401, f"nopsy wrong secret want 401 got {st} {body}")

st, _, body = req(nopsy + "/v1/models", "GET", None, {"Authorization": f"Bearer {token}"})
must(st == 200, f"nopsy models want 200 got {st} {body}")
must(any(m.get("id") == "nopsy-auto" and m.get("x_nopsy_virtual") is True for m in body.get("data", [])),
     f"nopsy models must list virtual nopsy-auto {body}")

st, _, raw = req_raw(
    aura + "/v1/chat/completions",
    "POST",
    {"model": "exaone", "stream": True, "messages": [{"role": "user", "content": "live-hop-stream"}]},
    {"X-Aura-Tenant-Id": "t1"},
)
must(st == 200, f"stream hop want 200 got {st} {raw}")
must(b"live-hop-stream" in raw, f"stream hop body {raw}")
proxy = load("proxy.json")["reqs"][-1]
must("no-store" in proxy["cache_control"].lower(), f"stream hop cache-control {proxy}")
must(token in proxy["authorization"], f"stream hop authorization {proxy}")
must('"stream": true' in proxy["body"] or '"stream":true' in proxy["body"],
     f"stream hop must send stream {proxy['body']}")
must('"model": "exaone"' in proxy["body"] or '"model":"exaone"' in proxy["body"],
     f"stream hop actual model {proxy['body']}")

st, hdrs, body = chat("live-hop-cache")
must(st == 200, f"hop chat want 200 got {st} {body}")
must(body["choices"][0]["message"]["content"] == "live-hop-cache", f"echo content {body}")
must(body.get("aura", {}).get("nopsy", {}).get("backend_pool") == "exaone",
     f"backend_pool want exaone got {body.get('aura')}")
must(body.get("aura", {}).get("nopsy", {}).get("resolved_model") == "exaone",
     f"resolved_model {body.get('aura')}")
proxy = load("proxy.json")["reqs"][-1]
must("no-store" in proxy["cache_control"].lower(), f"hop cache-control {proxy}")
must(token in proxy["authorization"], f"hop authorization {proxy}")
must('"model": "exaone"' in proxy["body"] or '"model":"exaone"' in proxy["body"],
     f"actual model name {proxy['body']}")

st, _, body = req(
    aura + "/v1/chat/completions", "POST",
    {"model": "aura-auto", "messages": [{"role": "user", "content": "hi"}]},
    {"X-Aura-Tenant-Id": "t1"},
)
must(st == 200, f"aura-auto hop want 200 got {st} {body}")
proxy = load("proxy.json")["reqs"][-1]
must('"model": "exaone"' in proxy["body"] or '"model":"exaone"' in proxy["body"],
     f"aura-auto must hop actual model {proxy['body']}")
must("aura-auto" not in proxy["body"], f"aura-auto must not be hopped {proxy['body']}")
mock_calls = load("mock.json")["calls"]

st, hdrs, body = req(
    nopsy + "/v1/chat/completions", "POST",
    {"model": "exaone", "messages": [{"role": "user", "content": "direct-nostore"}]},
    {"Authorization": f"Bearer {token}", "Cache-Control": "no-store"},
)
must(st == 200, f"direct no-store want 200 got {st} {body}")
must(hdrs.get("x-nopsy-cache-status") == "BYPASS", f"nopsy cache {hdrs}")
must(hdrs.get("x-nopsy-backend-pool") == "exaone", f"nopsy pool {hdrs}")

st, _, body = chat("live-hop-cache")
must(st == 200, f"cache hit want 200 got {st} {body}")
must(body.get("aura", {}).get("cache", {}).get("hit") is True, f"cache hit marker {body.get('aura')}")
must(load("mock.json")["calls"] == mock_calls + 1, "cache hit must skip Nopsy; only direct no-store added a mock call")

st, _, body = chat("메일 a@b.com")
must(st == 200, f"pii hop want 200 got {st} {body}")
must(body["choices"][0]["message"]["content"] == "메일 a@b.com", f"pii restore {body}")
sent = load("mock.json")["chat"][-1]["messages"][-1]["content"]
must("a@b.com" not in sent, f"upstream saw raw pii {sent}")
must("[[PII:EMAIL:" in sent, f"upstream missing vault token {sent}")
pii_calls = load("mock.json")["calls"]
st, _, body = chat("메일 a@b.com")
must(st == 200 and body.get("aura", {}).get("cache", {}).get("hit") is False,
     f"pii must not cache {body.get('aura')}")
must(load("mock.json")["calls"] == pii_calls + 1, "pii replay must call Nopsy")

st, _, body = req(
    nopsy + "/v1/chat/completions", "POST",
    {"model": "exaone", "messages": [{"role": "user", "content": "제 메일은 a@b.com 입니다"}]},
    {"Authorization": f"Bearer {token}"},
)
must(st == 400, f"leftover pii want 400 got {st} {body}")

embed_before = load("mock.json")["calls"]
st, _, body = req(
    nopsy + "/v1/embeddings", "POST",
    {"model": "bge-m3", "input": "제 메일은 a@b.com 입니다"},
    {"Authorization": f"Bearer {token}"},
)
must(st == 400, f"leftover embed pii want 400 got {st} {body}")
must(load("mock.json")["calls"] == embed_before, "leftover embed pii must not reach mock")

st, _, body = req(
    aura + "/v1/embeddings", "POST",
    {"model": "bge-m3", "input": "메일 a@b.com"},
    {"X-Aura-Tenant-Id": "t1"},
)
must(st == 200, f"embed hop want 200 got {st} {body}")
embed_in = load("mock.json")["embed"][-1]["input"]
embed_text = embed_in if isinstance(embed_in, str) else json.dumps(embed_in)
must("a@b.com" not in embed_text and "[[PII:EMAIL:" in embed_text, f"embed vault {embed_in}")
embed_proxy = [r for r in load("proxy.json")["reqs"] if r["path"].endswith("/embeddings")][-1]
must("no-store" in embed_proxy["cache_control"].lower(), f"embed hop cache-control {embed_proxy}")
must(token in embed_proxy["authorization"], f"embed hop authorization {embed_proxy}")

st, _, body = req(
    aura + "/v1/embeddings", "POST",
    {"model": "bge-m3", "input": "hi"},
    {"X-Aura-Tenant-Id": "missing"},
)
must(st == 403, f"embed hop missing mapping want 403 got {st} {body}")

st, _, body = req(
    aura + "/v1/embeddings", "POST",
    {"model": "bge-m3", "input": "hi"},
    {"X-Aura-Tenant-Id": "t-bad"},
)
must(st == 401, f"embed hop wrong secret want 401 got {st} {body}")

st, _, body = req(aura + "/v1/models", "GET", None, {"X-Aura-Tenant-Id": "t1"})
must(st == 200, f"aura models want 200 got {st} {body}")
must(all(not m.get("x_nopsy_virtual") for m in body.get("data", [])),
     f"aura models must hide virtual {body}")
must(all(m.get("id") != "nopsy-auto" for m in body.get("data", [])),
     f"aura models must omit nopsy-auto {body}")

mock_before = load("mock.json")["calls"]
posts_before = sum(1 for r in load("proxy.json")["reqs"] if r.get("path", "").endswith("/chat/completions"))
st, _, body = req(
    aura + "/v1/chat/completions", "POST",
    {"model": "nopsy-auto", "messages": [{"role": "user", "content": "hi"}]},
    {"X-Aura-Tenant-Id": "t1"},
)
must(st == 400, f"virtual hop want 400 got {st} {body}")
must(body.get("error") == "nopsy_virtual_model", f"virtual hop error {body}")
posts_after = sum(1 for r in load("proxy.json")["reqs"] if r.get("path", "").endswith("/chat/completions"))
must(posts_after == posts_before, "virtual hop must not POST chat to Nopsy")
must(load("mock.json")["calls"] == mock_before, "virtual hop must not reach mock upstream")
st, _, body = req(aura + "/v1/models", "GET", None, {"X-Aura-Tenant-Id": "missing"})
must(st == 403, f"aura models missing want 403 got {st} {body}")

png = bytes.fromhex(
    "89504e470d0a1a0a0000000d494844520000000800000008080600000000000000"
)
uri = "data:image/png;base64," + __import__("base64").b64encode(png).decode()
parts = [{"type": "text", "text": "imgs"}] + [
    {"type": "image_url", "image_url": {"url": uri}} for _ in range(5)
]
img_body = {"model": "exaone", "messages": [{"role": "user", "content": parts}]}
st, _, body = req(
    nopsy + "/v1/chat/completions",
    "POST",
    img_body,
    {"Authorization": f"Bearer {token}"},
)
must(st == 400, f"nopsy 5 images want 400 got {st} {body}")
must(body.get("error", {}).get("code") == "too_many_images", f"nopsy mm_limits {body}")
mock_before = load("mock.json")["calls"]
st, _, body = req(
    aura + "/v1/chat/completions",
    "POST",
    img_body,
    {"X-Aura-Tenant-Id": "t1"},
)
must(st == 400, f"hop 5 images want 400 got {st} {body}")
must(body.get("error") == "provider_rejected", f"hop mm_limits {body}")
must(load("mock.json")["calls"] == mock_before, "too_many_images must not reach mock upstream")

mock_before = load("mock.json")["calls"]
st, _, body = req(
    aura + "/v1/chat/completions",
    "POST",
    {"model": "exaone", "messages": [{"role": "user", "content": [
        {"type": "text", "text": "see"},
        {"type": "image_url", "image_url": {"url": "https://example.com/a.png"}},
    ]}]},
    {"X-Aura-Tenant-Id": "t1"},
)
must(st == 403, f"hop remote image want 403 got {st} {body}")
must(body.get("error") == "image_host_not_allowed", f"hop SSRF {body}")
must(load("mock.json")["calls"] == mock_before, "remote image must not reach nopsy")

st, _, body = req(
    aura + "/v1/chat/completions",
    "POST",
    {"model": "exaone", "messages": [{"role": "user", "content": "x" * (64 * 1024 * 1024)}]},
    {"X-Aura-Tenant-Id": "t1"},
    timeout=60,
)
must(st == 413, f"hop-only over 64 MiB want 413 got {st} {body}")
must(body.get("max_bytes") == 64 * 1024 * 1024, f"hop-only max_bytes {body}")

print("live hop assertions ok")
PY

ok "real nopsy-gateway hop: 403/401, no-store BYPASS, vault restore, leftover PII, cache skip, backend_pool, aura-auto actual model, virtual hide/reject, hop mm_limits, hop SSRF, embed 401"
echo "check-llm-gateway-nopsy-hop: PASS"
