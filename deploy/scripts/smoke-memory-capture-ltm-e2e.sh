#!/usr/bin/env bash
# Lab live: JetStream capture topic LTM → persist (topic+items+graph) verify.
set -euo pipefail
# shellcheck source=nats-box-lib.sh
source "$(dirname "${BASH_SOURCE[0]}")/nats-box-lib.sh"

ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
NS="${AURA_NS:-aura}"
TENANT="${AURA_TENANT_ID:-11111111-1111-4111-8111-111111111111}"
SESSION="ltm-e2e-$(date +%s)-$$"
MARKER="cap-${SESSION}"
PGIMAGE="${SMOKE_MEMORY_INJECT_PGIMAGE:-postgres:16-alpine}"
NATS_IMAGE="${SMOKE_NATS_BOX_IMAGE:-natsio/nats-box:0.14.3}"
PG_POD="aura-ltm-pg-$$"
NATS_POD="aura-ltm-nats-$$"

fail() { echo "FAIL: $*" >&2; exit 1; }
ok() { echo "OK: $*"; }

need() { command -v "$1" >/dev/null 2>&1 || fail "need $1"; }
need kubectl
need python3

cleanup() {
  kubectl -n "$NS" delete pod "$PG_POD" "$NATS_POD" --ignore-not-found --wait=false >/dev/null 2>&1 || true
}
trap cleanup EXIT

echo "== 0 Ready =="
kubectl -n "$NS" rollout status deploy/aura-memory-capture --timeout=120s || fail "capture not Ready"

HOST="$(kubectl -n "$NS" get configmap aura-pg-dsn -o jsonpath='{.data.AURA_DATABASE_HOST}')"
PORT="$(kubectl -n "$NS" get configmap aura-pg-dsn -o jsonpath='{.data.AURA_DATABASE_PORT}')"
DBNAME="$(kubectl -n "$NS" get configmap aura-pg-dsn -o jsonpath='{.data.AURA_DATABASE_NAME}')"
DBUSER="$(kubectl -n "$NS" get configmap aura-pg-dsn -o jsonpath='{.data.AURA_DATABASE_USER}')"
PASS="$(kubectl -n "$NS" get secret aura-pg-app -o jsonpath='{.data.password}' | python3 -c 'import sys,base64; print(base64.b64decode(sys.stdin.read().strip()).decode())')"
[[ -n "$HOST" && -n "$PASS" ]] || fail "DSN incomplete"
ok "session=$SESSION"

echo "== 1 ensure DDL/partitions =="
kubectl -n "$NS" run "$PG_POD" --restart=Never --image="$PGIMAGE" \
  --env="PGHOST=$HOST" --env="PGPORT=$PORT" --env="PGDATABASE=$DBNAME" \
  --env="PGUSER=$DBUSER" --env="PGPASSWORD=$PASS" \
  --command -- sleep 300 >/dev/null
kubectl -n "$NS" wait --for=condition=Ready "pod/$PG_POD" --timeout=90s >/dev/null

kubectl -n "$NS" exec -i "$PG_POD" -- psql -v ON_ERROR_STOP=1 < "$ROOT/deploy/sql/memory_topic_summaries.sql" >/dev/null
kubectl -n "$NS" exec -i "$PG_POD" -- psql -v ON_ERROR_STOP=1 < "$ROOT/deploy/sql/memory_nodes_edges.sql" >/dev/null

python3 - <<'PY' | kubectl -n "$NS" exec -i "$PG_POD" -- psql -v ON_ERROR_STOP=1 >/dev/null
from datetime import date

def first(d: date) -> date:
    return d.replace(day=1)

def add_month(d: date, n: int) -> date:
    y, m = d.year, d.month + n
    while m > 12:
        y += 1
        m -= 12
    while m < 1:
        y -= 1
        m += 12
    return date(y, m, 1)

today = date.today()
cur = first(today)
for start in (add_month(cur, -1), cur, add_month(cur, 1)):
    end = add_month(start, 1)
    tag = start.strftime("%Y_%m")
    for kind in ("short_term", "episodic"):
        parent = f"memory_items_{kind}"
        child = f"{parent}_{tag}"
        print(
            f"CREATE TABLE IF NOT EXISTS {child} PARTITION OF {parent} "
            f"FOR VALUES FROM ('{start.isoformat()}') TO ('{end.isoformat()}');"
        )
PY
ok "ddl+partitions"

echo "== 2 JetStream publish capture =="
run_nats_box "$NS" "$NATS_POD" "$NATS_IMAGE" 180 >/dev/null
kubectl -n "$NS" wait --for=condition=Ready "pod/$NATS_POD" --timeout=90s >/dev/null

PAYLOAD="$(python3 - <<PY
import json
print(json.dumps({
  "id": "capture:${SESSION}",
  "type": "memory.capture",
  "tenant_id": "${TENANT}",
  "payload": {
    "session_id": "${SESSION}",
    "turn_id": "turn-1",
    "text": "[[Person:Alice]]-knows->[[Person:Bob]] ${MARKER} Tokyo trip",
    "recent_turns": [
      {"role": "user", "content": "${MARKER} plan Tokyo"},
      {"role": "assistant", "content": "Alice knows Bob; Tokyo noted"}
    ]
  }
}))
PY
)"

printf '%s' "$PAYLOAD" | kubectl -n "$NS" exec -i "$NATS_POD" -- sh -c \
  'cat > /tmp/cap.json && nats --server nats://nats.aura.svc.cluster.local:4222 pub aura.tasks.memory.capture "$(cat /tmp/cap.json)"'
ok "published"

echo "== 3 wait + verify PG =="
# allow handler + persist
for i in 1 2 3 4 5 6 7 8 9 10; do
  TOPICS="$(kubectl -n "$NS" exec -i "$PG_POD" -- psql -At -v ON_ERROR_STOP=1 \
    -c "BEGIN; SELECT set_config('app.tenant_id','${TENANT}',true); SELECT count(*)::text FROM memory_topic_summaries WHERE session_id='${SESSION}'; COMMIT;" \
    | tail -n1 | tr -d '[:space:]')"
  if [[ "${TOPICS:-0}" =~ ^[1-9] ]]; then
    break
  fi
  sleep 1
done

VERIFY="$(kubectl -n "$NS" exec -i "$PG_POD" -- psql -At -v ON_ERROR_STOP=1 <<SQL
BEGIN;
SELECT set_config('app.tenant_id','${TENANT}',true);
SELECT 'topics='||count(*) FROM memory_topic_summaries WHERE session_id='${SESSION}';
SELECT 'items='||count(*) FROM memory_items WHERE session_id='${SESSION}';
SELECT 'types='||coalesce(string_agg(DISTINCT memory_type::text, ',' ORDER BY memory_type::text), '')
  FROM memory_items WHERE session_id='${SESSION}';
SELECT 'alice='||count(*) FROM memory_nodes WHERE name='Alice';
SELECT 'bob='||count(*) FROM memory_nodes WHERE name='Bob';
SELECT 'edges='||count(*) FROM memory_edges e
  JOIN memory_nodes s ON s.id=e.source_node_id
  JOIN memory_nodes t ON t.id=e.target_node_id
  WHERE s.name='Alice' AND t.name='Bob';
COMMIT;
SQL
)"
echo "$VERIFY"

echo "$VERIFY" | grep -q 'topics=1' || fail "expected topics=1 ($VERIFY)"
echo "$VERIFY" | grep -Eq 'items=[1-9]' || fail "expected items>=1 ($VERIFY)"
echo "$VERIFY" | grep -q 'short_term' || fail "expected short_term ($VERIFY)"
echo "$VERIFY" | grep -q 'episodic' || fail "expected episodic ($VERIFY)"
echo "$VERIFY" | grep -q 'alice=1' || fail "expected Alice node ($VERIFY)"
echo "$VERIFY" | grep -q 'bob=1' || fail "expected Bob node ($VERIFY)"
echo "$VERIFY" | grep -Eq 'edges=[1-9]' || fail "expected Alice-Bob edge ($VERIFY)"

ok "capture LTM persist verified"
echo "smoke-memory-capture-ltm-e2e: PASS"
