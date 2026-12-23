#!/usr/bin/env bash
# aura-otlp-ingester live tests in Docker (no cluster). PostgreSQL 16 behind the same PgBouncer image and pool
# mode as the CNPG Pooler (transaction), two databases migrated by the pinned Phoenix image's `db migrate` (the
# command of deploy/k8s/phoenix's Job). `aura` is written by the ingester tests; `phxref` by a running Phoenix
# (/v1/traces, through the Pooler too) so the comparison test can check that both paths leave identical rows.
# Then the E2E path: Node exporter → NATS → the ingester image → Pooler, incl. pause on a revision mismatch.
# Needs: docker, cargo, node (npm ci at the root). Usage: deploy/dev/otlp-ingester/run-live-tests.sh
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/../../.." && pwd)"
PHOENIX_IMAGE="${PHOENIX_IMAGE:-arizephoenix/phoenix:version-23.2.0}"
PG_IMAGE="${PG_IMAGE:-postgres:16-alpine}"
PGB_IMAGE="${PGB_IMAGE:-ghcr.io/cloudnative-pg/pgbouncer:1.26.1}"
NATS_IMAGE="${NATS_IMAGE:-nats:2.15.3-alpine}"
NAME="aura-otlp-live-$$"
NET="$NAME-net"
fail() { echo "FAIL: $*" >&2; exit 1; }
for c in docker cargo curl openssl node; do command -v "$c" >/dev/null || fail "missing $c"; done
TMP="$(mktemp -d)"
cleanup() {
  docker rm -f "$NAME-pg" "$NAME-pgb" "$NAME-mig1" "$NAME-mig2" "$NAME-phx" "$NAME-ui" "$NAME-nats" "$NAME-ing" >/dev/null 2>&1 || true
  docker network rm "$NET" >/dev/null 2>&1 || true
  rm -rf "$TMP"
}
trap cleanup EXIT

echo "== PostgreSQL + PgBouncer (transaction) =="
docker network create "$NET" >/dev/null
docker run -d --name "$NAME-pg" --network "$NET" -e POSTGRES_PASSWORD=pw "$PG_IMAGE" >/dev/null
sql() { docker exec -i "$NAME-pg" psql -XAtq -U postgres -v ON_ERROR_STOP=1 "$@"; }
for _ in $(seq 60); do sql -c 'SELECT 1' >/dev/null 2>&1 && break; sleep 1; done
sql -c 'CREATE DATABASE aura' -c 'CREATE DATABASE phxref' >/dev/null
sql -d aura -c 'CREATE SCHEMA phoenix' >/dev/null
sql -d phxref -c 'CREATE SCHEMA phoenix' >/dev/null
cat >"$TMP/pgbouncer.ini" <<INI
[databases]
* = host=$NAME-pg port=5432
[pgbouncer]
listen_addr = 0.0.0.0
listen_port = 5432
unix_socket_dir =
auth_type = scram-sha-256
auth_file = /etc/pgbouncer/userlist.txt
pool_mode = transaction
default_pool_size = 20
max_client_conn = 400
ignore_startup_parameters = extra_float_digits
INI
echo '"postgres" "pw"' >"$TMP/userlist.txt"
chmod 644 "$TMP"/*
docker run -d --name "$NAME-pgb" --network "$NET" --network-alias aura-pg-pooler -p 127.0.0.1::5432 \
  -v "$TMP:/etc/pgbouncer:ro" "$PGB_IMAGE" >/dev/null
PGB_PORT="$(docker port "$NAME-pgb" 5432/tcp | sed -n '1s/.*://p')"

echo "== Phoenix db migrate via Pooler ($PHOENIX_IMAGE) =="
# Same user, read-only root, env names and ConfigMap values as deploy/k8s/phoenix.
phx_args() { # db
  echo --user 65532:65532 --read-only --tmpfs /tmp:uid=65532 \
    -e PHOENIX_POSTGRES_HOST=aura-pg-pooler -e PHOENIX_POSTGRES_PORT=5432 -e PHOENIX_POSTGRES_DB="$1" \
    -e PHOENIX_POSTGRES_USER=postgres -e PHOENIX_POSTGRES_PASSWORD=pw \
    $(sed -n 's/^  \(PHOENIX_[A-Z_]*\): *"\{0,1\}\([^"]*\)"\{0,1\}$/-e \1=\2/p' "$ROOT/deploy/k8s/phoenix/configmap.yaml")
}
migrate() { # name db
  # shellcheck disable=SC2046
  docker run --name "$1" --network "$NET" $(phx_args "$2") \
    "$PHOENIX_IMAGE" -m phoenix.server.main db migrate >"$TMP/$1.log" 2>&1 \
    || { tail -30 "$TMP/$1.log"; fail "phoenix db migrate ($2)"; }
}
migrate "$NAME-mig1" aura
migrate "$NAME-mig2" phxref
REV="$(sql -d aura -c 'SELECT version_num FROM phoenix.alembic_version')"
echo "revision: $REV"
[[ "$REV" == "$(sql -d phxref -c 'SELECT version_num FROM phoenix.alembic_version')" ]] || fail "revisions differ"

echo "== Phoenix serve via Pooler (reference ingestion) =="
# shellcheck disable=SC2046
docker run -d --name "$NAME-phx" --network "$NET" -p 127.0.0.1::6006 $(phx_args phxref) \
  -e PHOENIX_ENABLE_AUTH=false "$PHOENIX_IMAGE" >/dev/null
PHX_PORT="$(docker port "$NAME-phx" 6006/tcp | sed -n '1s/.*://p')"
for _ in $(seq 90); do curl -fsS "http://127.0.0.1:$PHX_PORT/healthz" >/dev/null 2>&1 && break; sleep 1; done
curl -fsS "http://127.0.0.1:$PHX_PORT/healthz" >/dev/null || { docker logs "$NAME-phx" | tail -30; fail "phoenix not healthy"; }

echo "== cargo test -p aura-otlp-ingester (live, via Pooler) =="
cd "$ROOT"
mkdir -p target
AURA_OTLP_TEST_PG_URL="postgres://postgres:pw@127.0.0.1:$PGB_PORT/aura" \
AURA_OTLP_TEST_REF_PG_URL="postgres://postgres:pw@127.0.0.1:$PGB_PORT/phxref" \
AURA_OTLP_TEST_PHOENIX_URL="http://127.0.0.1:$PHX_PORT" \
  cargo test -p aura-otlp-ingester -- --nocapture --test-threads=4 >target/otlp-live.log 2>&1 \
  || { cat target/otlp-live.log; fail "cargo test"; }
grep -E '^test |test result' target/otlp-live.log
! grep -q '^skip:' target/otlp-live.log || fail "live tests skipped"
if docker logs "$NAME-phx" 2>&1 | grep -iE 'prepared statement|DuplicatePreparedStatement|InvalidSQLStatementName'; then
  fail "phoenix prepared-statement errors through the Pooler"
fi

echo "== E2E: Node exporter → NATS Core → aura-otlp-ingester image → Pooler → PG =="
docker build -q -f services/otlp-ingester/Dockerfile -t aura/otlp-ingester:local . >/dev/null
docker run -d --name "$NAME-nats" --network "$NET" --network-alias nats -p 127.0.0.1::4222 "$NATS_IMAGE" >/dev/null
NATS_PORT="$(docker port "$NAME-nats" 4222/tcp | sed -n '1s/.*://p')"
docker run -d --name "$NAME-ing" --network "$NET" --read-only \
  -e NATS_URL=nats://nats:4222 -e AURA_DATABASE_HOST=aura-pg-pooler -e AURA_DATABASE_USER=postgres \
  -e AURA_DATABASE_PASSWORD=pw -e AURA_DATABASE_NAME=aura -e AURA_OTLP_FLUSH_MS=200 \
  -e AURA_OTLP_SCHEMA_CHECK_SECS=1 -e AURA_OTLP_STATS_SECS=1 aura/otlp-ingester:local >/dev/null
for _ in $(seq 30); do docker logs "$NAME-ing" 2>&1 | grep 'subject=aura.otel.traces' >/dev/null && break; sleep 1; done
sleep 1
span_count() { sql -d aura -c "SELECT count(*) FROM phoenix.spans s JOIN phoenix.traces t ON t.id = s.trace_rowid
  JOIN phoenix.projects p ON p.id = t.project_rowid WHERE p.name = '$1'"; }
wait_spans() { for _ in $(seq 40); do [[ "$(span_count "$1")" == "$2" ]] && return 0; sleep 0.25; done; return 1; }
TENANT="e2e-$$-$RANDOM"
node deploy/dev/otlp-ingester/publish.js "nats://127.0.0.1:$NATS_PORT" "$TENANT" >/dev/null
wait_spans "$TENANT" 3 || { docker logs "$NAME-ing" | tail -20; fail "ingester did not store 3 spans"; }
ROOT_ROW="$(sql -d aura -c "SELECT s.cumulative_error_count, s.cumulative_llm_token_count_prompt,
  s.cumulative_llm_token_count_completion, ps.session_id FROM phoenix.spans s JOIN phoenix.traces t ON t.id = s.trace_rowid
  JOIN phoenix.project_sessions ps ON ps.id = t.project_session_rowid WHERE s.name = 'agent.run'
  AND t.project_rowid = (SELECT id FROM phoenix.projects WHERE name = '$TENANT')")"
[[ "$ROOT_ROW" == "1|11|4|sess-$TENANT" ]] || fail "root rollup/session: $ROOT_ROW"
echo "OK: 3 spans · root cumulative 1 error / 11+4 tokens · session"

echo "== E2E: revision mismatch pauses writes, matching revision resumes =="
sql -d aura -c "UPDATE phoenix.alembic_version SET version_num = 'not-pinned'" >/dev/null
for _ in $(seq 20); do docker logs "$NAME-ing" 2>&1 | grep 'paused: alembic_version' >/dev/null && break; sleep 0.25; done
T2="e2e-paused-$$-$RANDOM"
node deploy/dev/otlp-ingester/publish.js "nats://127.0.0.1:$NATS_PORT" "$T2" >/dev/null
sleep 2
[[ "$(span_count "$T2")" == 0 ]] || fail "wrote spans while revision mismatched"
sql -d aura -c "UPDATE phoenix.alembic_version SET version_num = '$REV'" >/dev/null
# The first "resumed" line is from startup; wait for the second.
for _ in $(seq 20); do (( $(docker logs "$NAME-ing" 2>&1 | grep -c 'resumed') >= 2 )) && break; sleep 0.25; done
node deploy/dev/otlp-ingester/publish.js "nats://127.0.0.1:$NATS_PORT" "$T2" >/dev/null
wait_spans "$T2" 3 || fail "did not resume after revision restored"
docker logs "$NAME-ing" 2>&1 | grep 'stats' | tail -1
echo "OK: paused spans dropped, resumed after fix"
docker stop -t 10 "$NAME-ing" >/dev/null
docker logs "$NAME-ing" 2>&1 | grep 'aura-otlp-ingester stopped' >/dev/null || fail "no graceful stop"

echo "== Phoenix UI as deployed (auth on) over the ingester's rows: deletes nothing =="
before="$(sql -d aura -c 'SELECT count(*) FROM phoenix.spans')"
# shellcheck disable=SC2046
docker run -d --name "$NAME-ui" --network "$NET" -p 127.0.0.1::6006 $(phx_args aura) \
  -e PHOENIX_SECRET="a1$(openssl rand -hex 20)" "$PHOENIX_IMAGE" >/dev/null
UI_PORT="$(docker port "$NAME-ui" 6006/tcp | sed -n '1s/.*://p')"
for _ in $(seq 90); do curl -fsS "http://127.0.0.1:$UI_PORT/healthz" >/dev/null 2>&1 && break; sleep 1; done
curl -fsS "http://127.0.0.1:$UI_PORT/healthz" >/dev/null || { docker logs "$NAME-ui" | tail -30; fail "phoenix UI not healthy"; }
code="$(curl -s -o /dev/null -w '%{http_code}' "http://127.0.0.1:$UI_PORT/v1/projects")"
[[ "$code" == 401 ]] || fail "phoenix UI must require auth (got $code)"
active="$(sql -d aura -c "SELECT count(*) FROM phoenix.project_trace_retention_policies
  WHERE coalesce((rule->>'max_days')::float, 0) > 0 OR coalesce((rule->>'max_count')::int, 0) > 0")"
[[ "$active" == 0 ]] || fail "phoenix has an active retention policy"
docker rm -f "$NAME-ui" >/dev/null
[[ "$(sql -d aura -c 'SELECT count(*) FROM phoenix.spans')" == "$before" ]] || fail "phoenix UI changed spans"
echo "PASS"
