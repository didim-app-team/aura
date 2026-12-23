#!/usr/bin/env bash
# Runs refresh-functions.sh and apply-runtime-envs.sh against a fake kubectl and a fake Fission router.
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
fail() { echo "FAIL: $*" >&2; exit 1; }
grep -q 'refresh-functions.sh"$' "$ROOT/deploy/scripts/apply-product.sh" || fail "apply-product.sh must refresh every Function"
grep -q 'refresh-functions.sh" aura-agent-invoke aura-agent-invoke-py' "$ROOT/deploy/scripts/apply-ghcr-pin.sh" \
  || fail "apply-ghcr-pin.sh must refresh the Functions whose Package it replaces"

T="$(mktemp -d)"
trap 'kill "${ROUTER:-}" 2>/dev/null || true; rm -rf "$T"' EXIT
mkdir "$T/bin"
cat >"$T/bin/kubectl" <<'PY'
#!/usr/bin/env python3
"""Just enough kubectl: Functions, Packages, Environments and pools in one JSON file."""
import json, os, re, subprocess, sys

path = os.environ["FAKE_STATE"]
s = json.load(open(path))
a = sys.argv[1:]
line = " ".join(a)
if a[:1] == ["-n"]:
    a = a[2:]
def save():
    s["log"].append(line)
    json.dump(s, open(path, "w"))
def bump(name):
    s["rv"] += 1
    s["pkg"][name] = str(s["rv"])
kind = a[1].split(".")[0] if len(a) > 1 else ""
if a[0] == "get" and kind == "function" and len(a) > 2 and not a[2].startswith("-"):
    f = s["fn"].get(a[2]) or sys.exit(1)
    out = a[-1]
    print(f["pkg"] if ".packageref.name" in out else f["rv"] if ".resourceversion" in out else f["env"])
elif a[0] == "get" and kind == "function":
    print("\n".join(f"{n} {f['env']}" for n, f in s["fn"].items()))
elif a[0] == "get" and kind == "package":
    print(s["pkg"][a[2]])
elif a[0] == "get" and kind == "environment":
    print("\n".join(f"{n} {g}" for n, g in s["env"].items()))
elif a[0] == "get" and kind == "deploy":
    if "-o name" in line:
        print("deploy/pool-" + re.search(r"environmentName=([\w-]+)", line)[1])
    else:  # the executor updates a pool only some reads after its Environment changed
        s["reads"] += 1
        if s["reads"] > 3:
            s["pool"] = dict(s["env"])
        save()
        print("\n".join(f"{n} {g}" for n, g in s["pool"].items()))
elif a[0] == "apply":
    s["env"].update(s["apply"]); save()
elif a[0] == "annotate":
    bump(a[2]); save()
elif a[0] == "patch":
    s["fn"][a[2]]["rv"] = json.loads(a[-1])["spec"]["package"]["packageref"]["resourceversion"]; save()
elif a[0] == "exec":
    sys.exit(subprocess.run(a[a.index("--") + 1:]).returncode)
else:
    save()
PY
cat >"$T/router.py" <<'PY'
import http.server, json, sys
class H(http.server.BaseHTTPRequestHandler):
    def do_POST(self):
        self.rfile.read(int(self.headers["content-length"]))
        stuck = self.path.endswith("aura-mcp-invoke") and open(sys.argv[1]).read().strip() == "stuck"
        self.send_response(429 if stuck else 400)
        if stuck:
            self.send_header("X-Fission-Component", "executor")
        self.end_headers()
        self.wfile.write(json.dumps({"reason": "capacity_exceeded"} if stuck else {"type": "mcp.invoke.error"}).encode())
    def log_message(self, *a): pass
srv = http.server.HTTPServer(("127.0.0.1", 0), H)
print(srv.server_port, flush=True)
srv.serve_forever()
PY
chmod +x "$T/bin/kubectl"
echo ok >"$T/mode"
python3 "$T/router.py" "$T/mode" >"$T/port" & ROUTER=$!
until [[ -s "$T/port" ]]; do sleep 0.1; done
export PATH="$T/bin:$PATH" FAKE_STATE="$T/state" FISSION_ROUTER_URL="http://127.0.0.1:$(cat "$T/port")" PROBE_SECONDS=1

reset() { # <environments that "apply" changes, as JSON>
  cat >"$T/state" <<JSON
{"rv": 100, "reads": 0, "log": [], "apply": $1,
 "fn": {"aura-agent-invoke": {"pkg": "aura-agent-invoke", "rv": "7", "env": "node"},
        "aura-mcp-invoke": {"pkg": "aura-mcp-invoke", "rv": "9", "env": "node"},
        "aura-mcp-invoke-py": {"pkg": "aura-mcp-invoke-py", "rv": "5", "env": "py"}},
 "pkg": {"aura-agent-invoke": "8", "aura-mcp-invoke": "9", "aura-mcp-invoke-py": "5"},
 "env": {"node": 1, "py": 1}, "pool": {"node": 1, "py": 1}}
JSON
}
state() { python3 -c 'import json,sys; s=json.load(open(sys.argv[1])); print(eval(sys.argv[2]))' "$T/state" "$1"; }
run() { bash "$ROOT/deploy/scripts/$1" "${@:2}" >"$T/out" 2>&1; }

reset '{}'
run refresh-functions.sh || { cat "$T/out"; fail "refresh"; }
[[ "$(state 's["fn"]["aura-agent-invoke"]["rv"]')" == 8 ]] || fail "an old packageref must become the current version"
[[ "$(state 's["fn"]["aura-mcp-invoke"]["rv"]')" -gt 100 ]] || fail "an equal packageref must still change"

reset '{}'
run apply-runtime-envs.sh || { cat "$T/out"; fail "apply without a change"; }
[[ "$(state 'sum(" patch " in l for l in s["log"])')" == 0 ]] || fail "no Environment changed, so no Function may be touched"

reset '{"node": 2}'
run apply-runtime-envs.sh || { cat "$T/out"; fail "apply with a change"; }
[[ "$(state 's["fn"]["aura-mcp-invoke-py"]["rv"]')" == 5 ]] || fail "a Function of an unchanged Environment was touched"
[[ "$(state 's["fn"]["aura-mcp-invoke"]["rv"]')" -gt 100 ]] || fail "a Function of the changed Environment was not refreshed"
[[ "$(state 's["pool"]["node"]')" == 2 ]] || fail "refreshed before the pool was updated"

echo stuck >"$T/mode"
reset '{}'
if run refresh-functions.sh; then fail "a Function that does not answer must fail"; fi
grep -q 'FAIL: aura-mcp-invoke:.*capacity_exceeded' "$T/out" || { cat "$T/out"; fail "must say which Function and why"; }
echo "check-refresh-functions: PASS"
