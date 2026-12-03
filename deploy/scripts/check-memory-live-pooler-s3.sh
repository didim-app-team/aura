#!/usr/bin/env bash
# Phase 4 static gate: memory live Pooler sqlx + S3 env wiring (no live cluster smoke required).
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
MEM="$ROOT/services/memory"
DESIGN="$MEM/DESIGN.md"
ROADMAP="$ROOT/ROADMAP.md"
HANDLERS="$MEM/src/handlers.rs"

fail() { echo "FAIL: $*" >&2; exit 1; }
ok() { echo "OK: $*"; }

[[ -f "$MEM/src/pg_dsn.rs" ]] || fail "missing pg_dsn.rs (Pooler DSN)"
[[ -f "$MEM/src/sqlx_client.rs" ]] || fail "missing sqlx_client.rs (live sqlx)"
[[ -f "$MEM/src/s3_env.rs" ]] || fail "missing s3_env.rs (AURA_S3_*)"
grep -q 'aura-pg-pooler' "$MEM/src/pg_dsn.rs" || fail "pg_dsn must require aura-pg-pooler host"
grep -q 'AURA_DATABASE_HOST' "$MEM/src/pg_dsn.rs" || fail "pg_dsn must read AURA_DATABASE_HOST"
grep -q 'struct SqlxClient' "$MEM/src/sqlx_client.rs" || fail "sqlx_client must define SqlxClient"
grep -q 'impl PgClient for SqlxClient' "$MEM/src/sqlx_client.rs" || fail "SqlxClient must impl PgClient"
grep -q 'sqlx' "$MEM/Cargo.toml" || fail "aura-memory must depend on sqlx"
grep -q 'pub mod pg_dsn' "$MEM/src/lib.rs" || fail "lib must export pg_dsn"
grep -q 'pub mod sqlx_client' "$MEM/src/lib.rs" || fail "lib must export sqlx_client"
grep -q 'pub mod s3_env' "$MEM/src/lib.rs" || fail "lib must export s3_env"
grep -q 'open_pg_client\|pg_client_from_env' "$HANDLERS" \
  || fail "handlers must select sqlx/RecordingClient via open_pg_client"
grep -q 'RecordingClient' "$MEM/src/store.rs" || fail "RecordingClient unit path must remain"
grep -q 'AURA_S3_ENDPOINT' "$MEM/src/s3_env.rs" || fail "s3_env must read AURA_S3_ENDPOINT"

# k8s: full Pooler DSN on capture/recall + batch cron
for MAN in \
  "$ROOT/deploy/k8s/memory-capture/deployment.yaml" \
  "$ROOT/deploy/k8s/memory-recall/deployment.yaml" \
  "$ROOT/deploy/k8s/memory-consolidate/cronjob.yaml" \
  "$ROOT/deploy/k8s/memory-ttl/cronjob.yaml" \
  "$ROOT/deploy/k8s/memory-archive/cronjob.yaml" \
  "$ROOT/deploy/k8s/memory-object-gc/cronjob.yaml"
do
  [[ -f "$MAN" ]] || fail "missing $MAN"
  grep -q 'AURA_DATABASE_HOST' "$MAN" || fail "$MAN must wire AURA_DATABASE_HOST"
  grep -q 'AURA_DATABASE_PASSWORD' "$MAN" || fail "$MAN must wire AURA_DATABASE_PASSWORD"
  grep -q 'aura-pg-dsn' "$MAN" || fail "$MAN must reference aura-pg-dsn"
  grep -q 'aura-pg-app' "$MAN" || fail "$MAN must reference aura-pg-app"
done

# S3 env on archive + object_gc only
for MAN in \
  "$ROOT/deploy/k8s/memory-archive/cronjob.yaml" \
  "$ROOT/deploy/k8s/memory-object-gc/cronjob.yaml"
do
  grep -q 'AURA_S3_ENDPOINT' "$MAN" || fail "$MAN must wire AURA_S3_ENDPOINT"
  grep -q 'aura-s3' "$MAN" || fail "$MAN must reference aura-s3"
  grep -q 'aura-object-store-creds' "$MAN" || fail "$MAN must reference aura-object-store-creds"
done

grep -Eq '\[x\].*live Pooler/S3' "$ROADMAP" \
  || fail "ROADMAP Phase4 live Pooler/S3 checkbox must be [x]"
grep -Eqi 'sqlx|Pooler DSN|RecordingClient' "$DESIGN" || fail "DESIGN must document live sqlx path"
grep -q 'check-memory-live-pooler-s3.sh' "$DESIGN" || fail "DESIGN Commands must list this check"

(cd "$ROOT" && cargo test -p aura-memory --lib pg_dsn --offline) || fail "pg_dsn tests failed"
(cd "$ROOT" && cargo test -p aura-memory --lib sqlx_client --offline) || fail "sqlx_client tests failed"
(cd "$ROOT" && cargo test -p aura-memory --lib s3_env --offline) || fail "s3_env tests failed"
(cd "$ROOT" && cargo test -p aura-memory --lib --offline) || fail "aura-memory lib tests failed"

ok "memory live Pooler sqlx + S3 env static wiring"
echo "check-memory-live-pooler-s3: PASS"
