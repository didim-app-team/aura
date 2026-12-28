#!/usr/bin/env bash
# M3.5 static gate: agent_invoke DESIGN + MQT + stream + archive + createAgent selftests.
# PG: memory_* forbidden; agent_checkpoints via checkpoints.js only.
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
DESIGN="$ROOT/services/agent-invoke/DESIGN.md"
DOCS="$ROOT/deploy/docs/agent-invoke-mqt.md"
CREATE_DOC="$ROOT/deploy/docs/agent-invoke-create-agent.md"
ARCHIVE_DOC="$ROOT/deploy/docs/fission-node-archive.md"
INVOKE_DIR="$ROOT/services/agent-invoke/nodejs"
K8S_DIR="$ROOT/deploy/k8s/agent-invoke"
ARCH="$ROOT/ARCHITECTURE.md"
ROADMAP="$ROOT/ROADMAP.md"
STRANGLER="$ROOT/deploy/docs/service-rust-strangler-lab.md"

fail() { echo "FAIL: $*" >&2; exit 1; }
ok() { echo "OK: $*"; }

[[ -f "$DESIGN" ]] || fail "missing $DESIGN"
[[ -f "$DOCS" ]] || fail "missing $DOCS"
[[ -f "$CREATE_DOC" ]] || fail "missing $CREATE_DOC"
[[ -f "$ARCHIVE_DOC" ]] || fail "missing $ARCHIVE_DOC"
[[ -d "$INVOKE_DIR" ]] || fail "missing $INVOKE_DIR"
[[ -d "$K8S_DIR" ]] || fail "missing $K8S_DIR"

grep -q 'aura.tasks.agent.invoke' "$DESIGN" || fail "DESIGN must name aura.tasks.agent.invoke"
grep -q 'aura.events.agent.invoke.done' "$DESIGN" || fail "DESIGN must name invoke.done"
grep -q 'aura.events.agent.invoke.error' "$DESIGN" || fail "DESIGN must name invoke.error"
grep -q 'aura.stream.' "$DESIGN" || fail "DESIGN must name aura.stream.<run_id>"
grep -Eqi 'PG|PostgreSQL|Zero Direct Write' "$DESIGN" || fail "DESIGN must mention PG / Zero Direct Write"
grep -Eqi 'agent_checkpoints|memory_\*' "$DESIGN" || fail "DESIGN must scope PG (memory forbid / checkpoints)"
grep -Eqi 'Non-goals' "$DESIGN" || fail "DESIGN must state Non-goals"
grep -q '## Commands' "$DESIGN" || fail "DESIGN must include ## Commands"
grep -Eqi 'minReplicaCount.*0|scale-to-zero' "$DESIGN" || fail "DESIGN must state scale-to-zero / minReplicaCount=0"
grep -Eqi 'archive|createAgent' "$DESIGN" || fail "DESIGN must mention archive / createAgent"
grep -Eqi 'mcp-invoke' "$DESIGN" || fail "DESIGN must reference mcp-invoke"

for t in 'run.started' 'token' 'tool.started' 'tool.finished' 'run.completed'; do
  grep -q "$t" "$DOCS" || fail "agent-invoke-mqt.md must document frame type $t"
done

HANDLER="$INVOKE_DIR/handler.js"
[[ -f "$HANDLER" ]] || fail "missing $HANDLER"
[[ -f "$INVOKE_DIR/run-turn-create-agent.js" ]] || fail "missing run-turn-create-agent.js"
[[ -f "$INVOKE_DIR/llm-gateway-model.js" ]] || fail "missing llm-gateway-model.js"
[[ -f "$INVOKE_DIR/checkpoints.js" ]] || fail "missing checkpoints.js"

# memory_* / direct pooler strings forbidden in handler shell
if grep -Eq 'memory_items|memory_embeddings|memory_nodes|memory_edges|memory_audit' \
  "$HANDLER" "$INVOKE_DIR/run-turn-create-agent.js" "$INVOKE_DIR/llm-gateway-model.js"; then
  fail "agent-invoke must not touch memory_* tables"
fi
if grep -Eq "require\(['\"]pg['\"]\)" "$HANDLER"; then
  fail "handler.js must not require pg — use checkpoints.js"
fi
# checkpoints.js may use pg + set_config(..., true) for agent_checkpoints only
if [[ -f "$INVOKE_DIR/checkpoints.js" ]]; then
  if grep -Eq 'memory_items|memory_embeddings|memory_nodes|memory_edges|memory_audit' \
    "$INVOKE_DIR/checkpoints.js"; then
    fail "checkpoints.js must not touch memory_*"
  fi
  if grep -Eq "set_config\([^)]*,\s*false\s*\)" "$INVOKE_DIR/checkpoints.js"; then
    fail "checkpoints.js must use set_config(..., true) only"
  fi
fi

node "$INVOKE_DIR/handler.selftest.js" || fail "handler.selftest.js failed"
node "$INVOKE_DIR/run-turn-create-agent.selftest.js" || fail "run-turn-create-agent.selftest.js failed"
node "$INVOKE_DIR/checkpoints.selftest.js" || fail "checkpoints.selftest.js failed"
node "$INVOKE_DIR/tool-frames.selftest.js" || fail "tool-frames.selftest.js failed"
node "$INVOKE_DIR/transcript-parts.selftest.js" || fail "transcript-parts.selftest.js failed"
node "$INVOKE_DIR/a2a-client.selftest.js" || fail "a2a-client.selftest.js failed"
grep -q 'aura-agent-pg' "$ROOT/deploy/k8s/agent-invoke/function.yaml" \
  || fail "agent-invoke Function must mount aura-agent-pg"
grep -q 'aura-agent-pg' "$ROOT/deploy/k8s/agent-invoke-py/function.yaml" \
  || fail "agent-invoke-py Function must mount aura-agent-pg"
! grep -q 'aura-openbao' "$ROOT/deploy/k8s/agent-invoke/function.yaml" \
  || fail "agent-invoke Function must not mount aura-openbao"
! grep -q 'aura-openbao' "$ROOT/deploy/k8s/agent-invoke-py/function.yaml" \
  || fail "agent-invoke-py Function must not mount aura-openbao"
! grep -Eq 'transit\.(js|py)|require\(.*/transit' "$ROOT/services/agent-invoke/nodejs/attachments.js" \
  || fail "agent-invoke must read plaintext attachment objects"
! grep -Eq 'transit|content_ref.enc|\benc\b' "$ROOT/services/agent-invoke/python/attachments.py" \
  || fail "python agent-invoke must read plaintext attachment objects"
bash "$ROOT/deploy/scripts/smoke-a2a-live.sh" || fail "smoke-a2a-live.sh failed"

MQT="$K8S_DIR/mqt.yaml"
FN="$K8S_DIR/function.yaml"
PKG="$K8S_DIR/package.yaml"
BUILD="$ROOT/deploy/scripts/build-agent-invoke-archive.sh"
[[ -f "$MQT" ]] || fail "missing $MQT"
[[ -f "$FN" ]] || fail "missing $FN"
[[ -f "$PKG" ]] || fail "missing $PKG"
[[ -f "$BUILD" ]] || fail "missing $BUILD"

grep -Eq 'type:[[:space:]]*archive' "$PKG" || fail "package.yaml must use type: archive"
if grep -Eq 'type:[[:space:]]*literal' "$PKG"; then
  fail "package.yaml must not use type: literal"
fi
grep -q 'build-agent-invoke-archive' "$PKG" || fail "package.yaml must cite build-agent-invoke-archive"
grep -q 'npm required' "$BUILD" || fail "build script must FAIL when npm missing (no silent sources-only zip)"
grep -q 'BUILD_INSTALL_DEPS:-full' "$BUILD" || fail "build script default deps must be full"

# npm missing → must fail closed (do not produce a tiny sources-only zip).
# Linux keeps npm in /usr/bin, so take everything there except npm.
NO_NPM="$(mktemp -d)"
trap 'rm -rf "$NO_NPM"' EXIT
for dir in /bin/ /usr/bin/; do
  find "$dir" -maxdepth 1 ! -type d ! -name npm -exec sh -c 'd=$1; shift; ln -sf "$@" "$d"' _ "$NO_NPM" {} +
done
if ! (export PATH="$NO_NPM"; bash "$BUILD") >/tmp/aura-agent-archive-no-npm.out 2>&1; then
  grep -q 'npm required' /tmp/aura-agent-archive-no-npm.out \
    || fail "no-npm build must mention 'npm required' (got $(head -c 200 /tmp/aura-agent-archive-no-npm.out))"
else
  fail "build must exit non-zero when npm is absent from PATH"
fi

bash "$BUILD" || fail "build-agent-invoke-archive.sh failed"
[[ -f "$K8S_DIR/archive.zip" ]] || fail "missing archive.zip after build"
python3 - "$K8S_DIR/archive.zip" <<'PY' || fail "archive.zip must include node_modules (full/nats deps)"
import sys, zipfile
z = zipfile.ZipFile(sys.argv[1])
sys.exit(0 if any(n.startswith("node_modules/") for n in z.namelist()) else 1)
PY

# M3.6: MQT retired → task-bridge (tombstone mqt.yaml keeps topic names for docs greps).
grep -Eqi 'retired|task-bridge' "$MQT" || fail "mqt.yaml must note M3.6 retirement / task-bridge"
grep -q 'aura.tasks.agent.invoke' "$MQT" || fail "tombstone must name aura.tasks.agent.invoke"
TB="$ROOT/deploy/k8s/nats-task-bridge/deployment.yaml"
[[ -f "$TB" ]] || fail "missing nats-task-bridge deployment"
grep -q 'aura-nats-task-bridge' "$TB" || fail "task-bridge deployment name"
if grep -q 'kind: MessageQueueTrigger' "$MQT"; then
  fail "agent-invoke mqt.yaml must not still be a live MessageQueueTrigger"
fi
grep -Eqi 'nodejs/|python/' "$DESIGN" || fail "DESIGN must document nodejs/python layout"

[[ -f "$ARCH" ]] || fail "missing $ARCH"
[[ -f "$ROADMAP" ]] || fail "missing $ROADMAP"
grep -Eq 'agent-invoke-mqt\.md' "$ARCH" || fail "ARCHITECTURE must link agent-invoke-mqt.md"
grep -Eq '\[x\].*`agent_invoke` MQT' "$ROADMAP" \
  || fail "ROADMAP M3 agent_invoke MQT checkbox must be [x]"
grep -Eq 'M3\.5|createAgent|archive' "$ROADMAP" || fail "ROADMAP must mention M3.5 / createAgent / archive"

[[ -f "$STRANGLER" ]] || fail "missing $STRANGLER"
grep -Eqi 'Function live canary' "$STRANGLER" \
  || fail "strangler-lab must document Function live canary window"
grep -q 'check-agent-invoke.sh' "$STRANGLER" \
  || fail "strangler-lab Function live canary must cite check-agent-invoke.sh"
grep -Eqi '실행 범위 밖|out of scope|not executed' "$STRANGLER" \
  || fail "strangler-lab must mark live canary execution out of scope"
grep -Eq '\[x\].*Function live `check-agent-invoke\.sh`' "$ROADMAP" \
  || fail "ROADMAP Phase 5 Function live canary docs checkbox must be [x]"

ok "agent_invoke DESIGN + MQT + archive + createAgent + PG scoped"
echo "check-agent-invoke: PASS"
