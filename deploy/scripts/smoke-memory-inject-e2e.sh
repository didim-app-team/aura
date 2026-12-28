#!/usr/bin/env bash
# Lab: Pooler seed short_term → recall → Gateway inject evidence (mem:MARKER).
# Static: SMOKE_MEMORY_INJECT_E2E_STATIC=1
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
NS="${AURA_NS:-aura}"
DOC="$ROOT/deploy/docs/memory-inject-e2e.md"
SUITE="$ROOT/deploy/docs/lab-e2e-suite.md"
INNER="$ROOT/deploy/scripts/smoke-memory-inject-e2e-inner.sh"
DDL="$ROOT/deploy/sql/memory_items.sql"
PGIMAGE="${SMOKE_MEMORY_INJECT_PGIMAGE:-postgres:16-alpine}"
CURL_IMAGE="${SMOKE_GATEWAY_CURL_IMAGE:-curlimages/curl:8.5.0}"
TENANT="${AURA_TENANT_ID:-11111111-1111-4111-8111-111111111111}"
SESSION="${AURA_INJECT_SESSION:-smoke-inject-session}"
PRINCIPAL="${AURA_PRINCIPAL_ID:-smoke-principal-a}"
MARKER="${AURA_INJECT_MARKER:-inject-e2e-$(date +%s)-$$}"
GATEWAY_BASE="${GATEWAY_BASE:-http://aura-gateway.${NS}.svc.cluster.local:8080}"
RECALL_BASE="${RECALL_BASE:-http://aura-memory-recall.${NS}.svc.cluster.local:8080}"
PG_POD=""
CURL_POD=""

fail() { echo "FAIL: $*" >&2; exit 1; }
ok() { echo "OK: $*"; }
need() { command -v "$1" >/dev/null 2>&1 || fail "need $1"; }

echo "== 0 static =="
[[ -f "$DOC" ]] || fail "missing $DOC"
[[ -f "$SUITE" ]] || fail "missing $SUITE"
[[ -f "$INNER" ]] || fail "missing $INNER"
[[ -f "$DDL" ]] || fail "missing $DDL"
grep -q 'Pooler' "$DOC" || fail "doc must name Pooler seed"
grep -q 'mem:' "$DOC" || fail "doc must name mem: evidence"
grep -q 'smoke-memory-inject-e2e' "$SUITE" || fail "suite must name inject smoke"
grep -q 'OK_INJECT_MEM' "$INNER" || fail "inner must emit OK_INJECT_MEM"
ok "docs + inner"

if [[ "${SMOKE_MEMORY_INJECT_E2E_STATIC:-}" == "1" ]]; then
  echo "smoke-memory-inject-e2e: PASS (static only)"
  exit 0
fi

need kubectl
need python3
[[ -x "$INNER" ]] || chmod +x "$INNER"

cleanup() {
  [[ -n "${PG_POD:-}" ]] && kubectl -n "$NS" delete pod "$PG_POD" --ignore-not-found --wait=false >/dev/null 2>&1 || true
  [[ -n "${CURL_POD:-}" ]] && kubectl -n "$NS" delete pod "$CURL_POD" --ignore-not-found --wait=false >/dev/null 2>&1 || true
}
trap cleanup EXIT

echo "== 1 Ready (recall + gateway + pooler DSN) =="
kubectl -n "$NS" rollout status deploy/aura-memory-recall --timeout=120s || fail "recall not Ready"
kubectl -n "$NS" rollout status deploy/aura-gateway --timeout=120s || fail "gateway not Ready"
HOST="$(kubectl -n "$NS" get configmap aura-pg-dsn -o jsonpath='{.data.AURA_DATABASE_HOST}')"
PORT="$(kubectl -n "$NS" get configmap aura-pg-dsn -o jsonpath='{.data.AURA_DATABASE_PORT}')"
DBNAME="$(kubectl -n "$NS" get configmap aura-pg-dsn -o jsonpath='{.data.AURA_DATABASE_NAME}')"
DBUSER="$(kubectl -n "$NS" get configmap aura-pg-dsn -o jsonpath='{.data.AURA_DATABASE_USER}')"
PASS="$(kubectl -n "$NS" get secret aura-pg-app -o jsonpath='{.data.password}' | python3 -c 'import sys,base64; print(base64.b64decode(sys.stdin.read().strip()).decode())')"
[[ -n "$HOST" && -n "$PASS" ]] || fail "DSN incomplete"
ok "DSN host=$HOST · marker=$MARKER"

MONTH_SQL="$(python3 - <<'PY'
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
months = [add_month(cur, -1), cur, add_month(cur, 1)]
stmts = []
for start in months:
    end = add_month(start, 1)
    tag = start.strftime("%Y_%m")
    child = f"memory_items_short_term_{tag}"
    stmts.append(
        f"CREATE TABLE IF NOT EXISTS {child} PARTITION OF memory_items_short_term "
        f"FOR VALUES FROM ('{start.isoformat()}') TO ('{end.isoformat()}');"
    )
print("\n".join(stmts))
PY
)"

SEED_SQL=$(cat <<EOF
${MONTH_SQL}
BEGIN;
SELECT set_config('app.tenant_id', '${TENANT}', true);
INSERT INTO memory_items (tenant_id, memory_type, content, session_id, principal_id)
  VALUES ('${TENANT}', 'short_term', '${MARKER}', '${SESSION}', '${PRINCIPAL}');
SELECT 'seeded=' || count(*)::text FROM memory_items
  WHERE content = '${MARKER}' AND session_id = '${SESSION}';
COMMIT;
EOF
)

echo "== 2 Pooler ensure DDL + seed =="
PG_POD="aura-smoke-inject-pg-$$"
kubectl -n "$NS" delete pod "$PG_POD" --ignore-not-found --wait=false >/dev/null 2>&1 || true
kubectl -n "$NS" run "$PG_POD" --restart=Never --image="$PGIMAGE" \
  --env="PGHOST=$HOST" --env="PGPORT=$PORT" --env="PGDATABASE=$DBNAME" \
  --env="PGUSER=$DBUSER" --env="PGPASSWORD=$PASS" \
  --command -- sleep 600 >/dev/null
kubectl -n "$NS" wait --for=condition=Ready "pod/$PG_POD" --timeout=120s || fail "pg smoke pod not Ready"

EXIST="$(kubectl -n "$NS" exec "$PG_POD" -- \
  psql -At -c "SELECT COALESCE(to_regclass('public.memory_items')::text, '');" 2>&1)" \
  || fail "psql existence check failed: $EXIST"
if [[ -z "${EXIST// }" ]]; then
  ok "memory_items missing — applying $DDL"
  DDL_OUT="$(kubectl -n "$NS" exec -i "$PG_POD" -- psql -v ON_ERROR_STOP=1 < "$DDL" 2>&1)" \
    || fail "DDL apply failed: $DDL_OUT"
else
  ok "memory_items present ($EXIST)"
fi

OUT="$(printf '%s\n' "$SEED_SQL" | kubectl -n "$NS" exec -i "$PG_POD" -- \
  psql -v ON_ERROR_STOP=1 -At 2>&1)" || fail "psql seed failed:
$OUT"
grep -qx 'seeded=1' <<<"$OUT" || fail "seed count:
$OUT"
ok "seeded marker via Pooler"

echo "== 3 recall + invoke =="
CURL_POD="aura-smoke-inject-curl-$$"
kubectl -n "$NS" delete pod "$CURL_POD" --ignore-not-found --wait=false >/dev/null 2>&1 || true
kubectl -n "$NS" run "$CURL_POD" --restart=Never --image="$CURL_IMAGE" \
  --command -- sleep 3600 >/dev/null
kubectl -n "$NS" wait --for=condition=Ready "pod/$CURL_POD" --timeout=60s >/dev/null
kubectl -n "$NS" cp "$INNER" "$CURL_POD:/tmp/smoke-memory-inject-e2e-inner.sh"

TOKEN="$(bash "$ROOT/deploy/scripts/mint-user-token.sh" "${AURA_TENANT_ID:-11111111-1111-4111-8111-111111111111}" "$PRINCIPAL")"
RUN_OUT=$(kubectl -n "$NS" exec "$CURL_POD" -- \
  env GATEWAY_BASE="$GATEWAY_BASE" RECALL_BASE="$RECALL_BASE" \
      AURA_TENANT_ID="$TENANT" AURA_USER_TOKEN="$TOKEN" AURA_PRINCIPAL_ID="$PRINCIPAL" \
      AURA_INJECT_MARKER="$MARKER" AURA_INJECT_SESSION="$SESSION" \
      AURA_SMOKE_AGENT="${AURA_SMOKE_AGENT:-research-agent}" \
      AURA_SMOKE_AGENT_VERSION="${AURA_SMOKE_AGENT_VERSION:-${SCAFFOLD_VERSION:-3}-nodejs}" \
  sh /tmp/smoke-memory-inject-e2e-inner.sh)
printf '%s\n' "$RUN_OUT"
grep -q OK_RECALL_MARKER <<<"$RUN_OUT" || fail "missing OK_RECALL_MARKER"
grep -q OK_INJECT_MEM <<<"$RUN_OUT" || fail "missing OK_INJECT_MEM"
grep -q INNER_PASS <<<"$RUN_OUT" || fail "missing INNER_PASS"

ok "inject E2E"
echo "smoke-memory-inject-e2e: PASS"
