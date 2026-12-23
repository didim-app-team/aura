#!/usr/bin/env bash
# agent-invoke's own database login, end to end on this machine: real PostgreSQL with the product DDL, real
# PgBouncer (transaction mode, auth_query as CloudNativePG sets it up), the real ensure script and the real
# Node and Python checkpoint stores. kubectl and the operator are a stand-in (deploy/dev/agent-db-role/kubectl).
# No cluster is used. Needs in PATH: initdb, pg_ctl, psql (pgvector available), pgbouncer, node (npm ci), and
# python3 with requirements.txt (or PYTHON=…). Where to get them: deploy/docs/agent-checkpoints.md «검증».
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
DEV="$ROOT/deploy/dev/agent-db-role"
ENSURE="$ROOT/deploy/scripts/ensure-agent-checkpoint-dsn.sh"
PYTHON="${PYTHON:-python3}"
fail() { echo "FAIL: $*" >&2; exit 1; }
for c in initdb pg_ctl psql pgbouncer node "$PYTHON"; do command -v "$c" >/dev/null || fail "missing $c"; done
TMP="$(mktemp -d)"
cleanup() {
  [[ ! -f "$TMP/pgb.pid" ]] || kill "$(cat "$TMP/pgb.pid")" 2>/dev/null || true
  pg_ctl -D "$TMP/pg" -m immediate stop >/dev/null 2>&1 || true
  rm -rf "$TMP"
}
trap cleanup EXIT
unset KUBECONFIG PGHOST PGUSER PGPASSWORD PGDATABASE PGPORT
port() { python3 -c 'import socket; s=socket.socket(); s.bind(("127.0.0.1",0)); print(s.getsockname()[1])'; }

echo "== PostgreSQL, PgBouncer, product DDL =="
PGPORT="$(port)"; BPORT="$(port)"
export PGPORT
printf 'local all all trust\nhost all all 127.0.0.1/32 scram-sha-256\n' >"$TMP/hba"
initdb -D "$TMP/pg" -U postgres -A trust >/dev/null
cp "$TMP/hba" "$TMP/pg/pg_hba.conf"
pg_ctl -D "$TMP/pg" -l "$TMP/pg.log" -w -o "-k $TMP -c listen_addresses=127.0.0.1" start >/dev/null
su_sql() { psql -XAtq -h "$TMP" -U postgres -v ON_ERROR_STOP=1 "$@"; }
owner_sql() { psql -XAtq -h "$TMP" -U aura -d aura -v ON_ERROR_STOP=1 "$@"; }
OWNER_PASS="owner-canary-$RANDOM$RANDOM" AUTH_PASS="auth-$RANDOM$RANDOM"
su_sql -d postgres >/dev/null <<SQL
CREATE ROLE aura LOGIN PASSWORD '$OWNER_PASS';
CREATE ROLE cnpg_pooler_pgbouncer LOGIN PASSWORD '$AUTH_PASS';
CREATE DATABASE aura OWNER aura;
CREATE FUNCTION public.user_search(uname text) RETURNS TABLE (usename name, passwd text) LANGUAGE sql SECURITY DEFINER
  AS 'SELECT usename, passwd FROM pg_catalog.pg_shadow WHERE usename=\$1';
REVOKE ALL ON FUNCTION public.user_search(text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.user_search(text) TO cnpg_pooler_pgbouncer;
SQL
su_sql -d aura -c "CREATE EXTENSION vector"
printf '"cnpg_pooler_pgbouncer" "%s"\n' "$AUTH_PASS" >"$TMP/users"
cat >"$TMP/pgb.ini" <<INI
[databases]
* = host=127.0.0.1 port=$PGPORT
[pgbouncer]
listen_addr = 127.0.0.1
listen_port = $BPORT
unix_socket_dir =
auth_type = scram-sha-256
auth_file = $TMP/users
auth_user = cnpg_pooler_pgbouncer
auth_dbname = postgres
auth_query = SELECT usename, passwd FROM public.user_search(\$1)
pool_mode = transaction
default_pool_size = 5
server_login_retry = 1
ignore_startup_parameters = extra_float_digits
logfile = $TMP/pgb.log
pidfile = $TMP/pgb.pid
INI
pgbouncer -q -d "$TMP/pgb.ini"
mapfile -t DDL < <(for s in control memory; do
  sed -n '/^ENSURE_FILES=(/,/^)/p' "$ROOT/deploy/scripts/apply-$s-ddl.sh"
done | grep '\.sql' | tr -d ' ')
[[ ${#DDL[@]} -gt 5 ]] || fail "cannot read ENSURE_FILES"
for _ in 1 2; do
  for f in "${DDL[@]}"; do owner_sql -f "$ROOT/deploy/sql/$f" >/dev/null 2>"$TMP/err" || fail "$f: $(cat "$TMP/err")"; done
done
T1=11111111-1111-4111-8111-111111111111
owner_sql >/dev/null <<SQL
SELECT set_config('app.tenant_id', '$T1', false);
INSERT INTO memory_items (tenant_id, principal_id, session_id, memory_type, content) VALUES ('$T1', 'p1', 's1', 'long_term', 'x');
INSERT INTO memory_object_deletions (tenant_id, object_key, state, etag, last_modified, claimed_at)
  VALUES ('$T1', 'tenants/$T1/refs/gone', 'deleted', 'e', now(), now());
INSERT INTO memory_erased_sessions (tenant_id, session_id, request_id, cutoff) VALUES ('$T1', 's-erased', gen_random_uuid(), now() + interval '1 hour');
SQL

echo "== an installation that still hands out the owner's login =="
export FAKE_KUBE="$TMP/kube" FAKE_PG_SOCKET="$TMP" AURA_NS=aura
mkdir "$TMP/kube" "$TMP/bin"
ln -s "$DEV/kubectl" "$TMP/bin/kubectl"
echo 1 >"$TMP/kube/rv"
NODE_BIN="$(command -v node)"
export PATH="$TMP/bin:$PATH"
put() { python3 -c 'import json,sys; print(json.dumps({"kind":sys.argv[1],"metadata":{"name":sys.argv[2],"namespace":sys.argv[3]},**json.loads(sys.argv[4])}))' "$@" | kubectl apply -f -; }
put Secret aura-pg-app aura "{\"stringData\":{\"password\":\"$OWNER_PASS\"}}"
put Secret aura-agent-pg default "{\"stringData\":{\"AURA_DATABASE_URL\":\"postgresql://aura:$OWNER_PASS@old\"}}"
put ConfigMap aura-pg-dsn aura "{\"data\":{\"AURA_DATABASE_HOST\":\"aura-pg-pooler.localhost\",\"AURA_DATABASE_PORT\":\"$BPORT\",\"AURA_DATABASE_NAME\":\"aura\",\"AURA_DATABASE_USER\":\"aura\"}}"
put Cluster aura-pg aura '{"spec":{"managed":{"roles":[{"name":"aura_backup","passwordSecret":{"name":"aura-backup-pg"}}]}}}'
field() { python3 -c 'import base64,json,sys; print(base64.b64decode(json.load(open(sys.argv[1]))["data"][sys.argv[2]]).decode())' "$TMP/kube/$1" "$2"; }
DSN_FILE=default.secret.aura-agent-pg.json
before="$(cat "$TMP/kube/$DSN_FILE")"

echo "== a role that cannot log in leaves the old Secret alone =="
if FAKE_OPERATOR_DOWN=1 AGENT_ROLE_WAIT_S=1 bash "$ENSURE" >"$TMP/out" 2>&1; then fail "passed without a role"; fi
[[ "$(cat "$TMP/kube/$DSN_FILE")" == "$before" ]] || fail "the Secret changed after a failure"

echo "== switch, then run again =="
# The first try left the role declared; the operator now catches up.
python3 - "$TMP/kube/aura.cluster.aura-pg.json" <<'PY'
import json, sys
c = json.load(open(sys.argv[1]))
c["spec"]["managed"]["roles"] = [r for r in c["spec"]["managed"]["roles"] if r["name"] == "aura_backup"]
json.dump(c, open(sys.argv[1], "w"))
PY
bash "$ENSURE" >>"$TMP/out" 2>&1 || fail "ensure: $(tail -20 "$TMP/out")"
after="$(cat "$TMP/kube/$DSN_FILE")"
bash "$ENSURE" >>"$TMP/out" 2>&1 || fail "second run: $(tail -20 "$TMP/out")"
[[ "$(cat "$TMP/kube/$DSN_FILE")" == "$after" ]] || fail "a second run changed the Secret (Function pods would restart)"
DSN="$(field "$DSN_FILE" AURA_DATABASE_URL)"
AGENT_PASS="$(field aura.secret.aura-pg-agent.json password)"
[[ "$DSN" == "postgresql://aura_agent:"* && "$DSN" != *"$OWNER_PASS"* ]] || fail "wrong login in aura-agent-pg"
python3 - "$TMP/kube/aura.cluster.aura-pg.json" <<'PY'
import json, sys
names = [r["name"] for r in json.load(open(sys.argv[1]))["spec"]["managed"]["roles"]]
assert names == ["aura_backup", "aura_agent"], names
PY
for secret in "$OWNER_PASS" "$AGENT_PASS"; do
  ! grep -qF "$secret" "$TMP/out" || fail "a password was printed"
  ! grep -qF "$secret" "$TMP/kube/argv.log" || fail "a password was in kubectl's arguments"
done
! compgen -G "$TMP/kube/*.pod.*" >/dev/null || fail "the psql pod was left behind"

echo "== the real checkpoint stores =="
for who in agent owner; do
  export DSN="postgresql://aura:$OWNER_PASS@127.0.0.1:$BPORT/aura"
  [[ $who == owner ]] || DSN="postgresql://aura_agent:$AGENT_PASS@127.0.0.1:$BPORT/aura"
  "$NODE_BIN" "$DEV/checkpoints.mjs" "node-$who" || fail "Node store as $who"
  "$PYTHON" "$DEV/checkpoints.py" "py-$who" || fail "Python store as $who"
done

echo "== everything else is refused =="
as_agent() { PGPASSWORD="$AGENT_PASS" psql -XAtq -h 127.0.0.1 -p "$BPORT" -U aura_agent -d "${DB:-aura}" -v ON_ERROR_STOP=1 "$@"; }
TEN="SELECT set_config('app.tenant_id', '$T1', true)"
[[ "$(as_agent -1 -c "$TEN" -c "SELECT count(*) FROM agent_checkpoints" | tail -1)" == 8 ]] || fail "the tenant's checkpoints are not visible"
[[ "$(as_agent -c "SELECT count(*) FROM agent_checkpoints")" == 0 ]] || fail "checkpoints visible without a tenant"
refused() { # <what the error must say> <sql>
  if as_agent -1 -c "$TEN" -c "$2" >/dev/null 2>"$TMP/err"; then fail "accepted: $2"; fi
  grep -qE "$1" "$TMP/err" || fail "$2 → $(cat "$TMP/err")"
}
D="permission denied"
owner_sql -c "CREATE TABLE made_later (tenant_id uuid)" -c "CREATE FUNCTION made_later() RETURNS int LANGUAGE sql AS 'SELECT 1'"
owner_sql -c "CREATE TABLE memory_audit_2031_01 PARTITION OF memory_audit FOR VALUES FROM ('2031-01-01') TO ('2031-02-01')"
n=0
while read -r t; do
  [[ "$t" != agent_checkpoints ]] || continue
  refused "$D" "SELECT 1 FROM $t"
  refused "$D" "DELETE FROM $t"
  n=$((n + 1))
done < <(owner_sql -c "SELECT oid::regclass FROM pg_class WHERE relnamespace = 'public'::regnamespace AND relkind IN ('r', 'p', 'v', 'm')")
[[ $n -gt 30 ]] || fail "only $n tables tried"
refused "$D" "INSERT INTO memory_items (tenant_id, principal_id, memory_type, content) VALUES ('$T1', 'p', 'long_term', 'x')"
refused "$D" "UPDATE source_meta SET status = 'retired'"
refused "$D" "UPDATE agent_checkpoints SET kind = 'turn'"
refused "$D" "DELETE FROM agent_checkpoints"
refused "$D" "TRUNCATE agent_checkpoints"
refused "$D" "INSERT INTO agent_checkpoints (tenant_id, run_id, session_id, principal_id, seq, kind, created_at) VALUES ('$T1', 'r', 's', 'p', 1, 'turn', now())"
refused "row-level security" "INSERT INTO agent_checkpoints (tenant_id, run_id, session_id, principal_id, seq, kind) VALUES ('22222222-2222-4222-8222-222222222222', 'r', 's', 'p', 1, 'turn')"
refused "must be owner" "ALTER TABLE agent_checkpoints DISABLE ROW LEVEL SECURITY"
refused "must be owner" "ALTER TABLE agent_checkpoints NO FORCE ROW LEVEL SECURITY"
refused "must be owner" "DROP POLICY agent_checkpoints_tenant_isolation ON agent_checkpoints"
refused "row-level security" "SET LOCAL row_security = off; SELECT kind FROM agent_checkpoints"
refused "$D" "SET ROLE aura"
refused "$D" "CREATE ROLE x"
refused "$D" "ALTER ROLE aura_agent BYPASSRLS"
refused "$D" "CREATE TABLE x (i int)"
refused "$D" "CREATE TEMP TABLE x (i int)"
refused "$D" "CREATE SCHEMA x"
refused "$D" "CREATE FUNCTION x() RETURNS int LANGUAGE sql AS 'SELECT 1'"
refused "$D" "SELECT made_later()"
refused "$D" "SELECT memory_session_lock_id('$T1', 's')"
refused "$D" "SELECT compliance_erase_counts(NULL, now())"
refused "$D" "COPY agent_checkpoints TO PROGRAM 'true'"
refused "$D" "SELECT passwd FROM pg_shadow"
DB=postgres refused "$D" "SELECT * FROM public.user_search('aura')"

echo "== the ensure notices a grant that should not be there, and removes direct ones =="
owner_sql -c "GRANT SELECT ON memory_items TO aura_agent"
bash "$ENSURE" >/dev/null 2>"$TMP/err" || fail "$(cat "$TMP/err")"
refused "$D" "SELECT 1 FROM memory_items"
owner_sql -c "GRANT SELECT ON memory_items TO PUBLIC"
if bash "$ENSURE" >/dev/null 2>"$TMP/err"; then fail "a table open to everyone was not noticed"; fi
grep -q "aura_agent can use memory_items" "$TMP/err" || fail "$(cat "$TMP/err")"

echo "== the documented way to remove the role =="
owner_sql -c "REVOKE SELECT ON memory_items FROM PUBLIC"
if su_sql -d postgres -c "DROP ROLE aura_agent" 2>/dev/null; then fail "the role had no rights to take back"; fi
su_sql -d aura -c "REVOKE ALL ON agent_checkpoints FROM aura_agent"
su_sql -d postgres -c "DROP ROLE aura_agent"

echo
echo "smoke-agent-db-role: PASS"
